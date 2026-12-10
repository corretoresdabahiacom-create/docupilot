import { and, eq, isNull, notInArray, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  MAX_VERSIONS_PER_DOCUMENT,
  UPLOAD_URL_TTL_SECONDS,
  uploadPrecheckSchema,
  uploadRequestSchema,
  validateUpload,
  type ErrorCode,
  type Quotas,
} from '@docupilot/shared';
import { verifyTurnstile } from '../auth/turnstile';
import { runBatch } from '../db/batch';
import {
  documentHashes,
  documentMetadata,
  documents,
  documentVersions,
  folders,
  uploads,
  workspaceMembers,
  workspaces,
} from '../db/schema';
import { assertFolderAccess, getFolderAccess } from '../access';
import { AppError, notFound } from '../errors';
import { auditEntry, clientIp, parseBody } from '../http';
import { requireAuth } from '../middleware/auth';
import { requireWorkspacePermission } from '../middleware/workspace';
import { loadQuotas } from '../quotas';
import type { AppVariables, Db } from '../types';

export const uploadRoutes = new Hono<{ Variables: AppVariables }>();
uploadRoutes.use('*', requireAuth);

const HEAD_BYTES = 4096;
const TAIL_BYTES = 65536;
const createSchema = uploadRequestSchema.omit({ workspaceId: true });

const FILE_ERROR_STATUS: Record<string, number> = {
  FILE_TYPE_NOT_ALLOWED: 415,
  FILE_TOO_LARGE: 413,
  FILE_CONTENT_MISMATCH: 422,
};

async function assertQuota(
  db: Db,
  quotas: Quotas,
  workspaceId: string,
  userId: string,
  size: number,
  newDocument = true,
): Promise<void> {
  const ws = (
    await db
      .select({
        used: workspaces.storageBytesUsed,
        docs: workspaces.documentCount,
        isPersonal: workspaces.isPersonal,
      })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1)
  )[0];
  if (!ws) throw notFound();
  const total = (
    await db
      .select({ total: sql<number>`coalesce(sum(${workspaces.storageBytesUsed}), 0)` })
      .from(workspaces)
  )[0]?.total;
  const exceeded =
    size > quotas.maxFileBytes ||
    ws.used + size > quotas.storageBytesPerWorkspace ||
    (newDocument && ws.docs + 1 > quotas.documentsPerWorkspace) ||
    Number(total ?? 0) + size > quotas.storageBytesGlobal;
  if (!exceeded && !ws.isPersonal) await assertMemberQuota(db, quotas, workspaceId, userId, size);
  if (exceeded) {
    throw new AppError(
      size > quotas.maxFileBytes ? 'FILE_TOO_LARGE' : 'QUOTA_EXCEEDED',
      size > quotas.maxFileBytes ? 413 : 429,
      'Quota do plano gratuito excedida.',
    );
  }
}

/**
 * Cota por membro (Fase 7), só em workspace de empresa: soma dos bytes das versões enviadas
 * pelo membro neste workspace contra o limite dele (`workspace_members.quota_bytes` ou o padrão).
 */
async function assertMemberQuota(
  db: Db,
  quotas: Quotas,
  workspaceId: string,
  userId: string,
  size: number,
): Promise<void> {
  const member = (
    await db
      .select({ quota: workspaceMembers.quotaBytes })
      .from(workspaceMembers)
      .where(
        and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)),
      )
      .limit(1)
  )[0];
  const limit = member?.quota ?? quotas.storageBytesPerMember;
  const used = Number(
    (
      await db
        .select({ total: sql<number>`coalesce(sum(${documentVersions.sizeBytes}), 0)` })
        .from(documentVersions)
        .where(
          and(
            eq(documentVersions.workspaceId, workspaceId),
            eq(documentVersions.createdBy, userId),
          ),
        )
    )[0]?.total ?? 0,
  );
  if (used + size > limit) {
    throw new AppError('QUOTA_EXCEEDED', 429, 'A cota de armazenamento do membro foi excedida.', {
      scope: 'member',
    });
  }
}

/** Documento do workspace que já tem versão com este SHA-256 (duplicado exato). */
async function findDuplicate(
  db: Db,
  workspaceId: string,
  sha256: string,
  hiddenFolderIds: string[] = [],
) {
  return (
    await db
      .select({ documentId: documentVersions.documentId, name: documents.name })
      .from(documentHashes)
      .innerJoin(documentVersions, eq(documentVersions.id, documentHashes.documentVersionId))
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(
        and(
          eq(documentHashes.workspaceId, workspaceId),
          eq(documentHashes.sha256, sha256),
          hiddenFolderIds.length > 0
            ? or(isNull(documents.folderId), notInArray(documents.folderId, hiddenFolderIds))
            : undefined,
        ),
      )
      .limit(1)
  )[0];
}

async function versionStats(db: Db, documentId: string) {
  const row = (
    await db
      .select({
        count: sql<number>`count(*)`,
        max: sql<number>`coalesce(max(${documentVersions.versionNumber}), 0)`,
      })
      .from(documentVersions)
      .where(eq(documentVersions.documentId, documentId))
  )[0];
  return { count: Number(row?.count ?? 0), max: Number(row?.max ?? 0) };
}

uploadRoutes.post(
  '/:workspaceId/uploads/precheck',
  requireWorkspacePermission('edit'),
  async (c) => {
    const { db } = c.get('deps');
    const { workspaceId } = c.get('member');
    const input = await parseBody(c, uploadPrecheckSchema);
    if (input.folderId) await assertFolderAccess(c, input.folderId, 'edit');
    const hidden = (await getFolderAccess(c)).hiddenIds;
    const duplicate = await findDuplicate(db, workspaceId, input.sha256, hidden);
    const sameName = (
      await db
        .select({ documentId: documents.id, name: documents.name })
        .from(documents)
        .where(
          and(
            eq(documents.workspaceId, workspaceId),
            eq(documents.name, input.fileName),
            input.folderId ? eq(documents.folderId, input.folderId) : isNull(documents.folderId),
          ),
        )
        .limit(1)
    )[0];
    return c.json({
      duplicate: duplicate ?? null,
      // Mesmo nome com conteúdo diferente: o cliente pode oferecer "enviar como nova versão".
      sameName: sameName && sameName.documentId !== duplicate?.documentId ? sameName : null,
    });
  },
);

uploadRoutes.post('/:workspaceId/uploads', requireWorkspacePermission('edit'), async (c) => {
  const { db, storage, config } = c.get('deps');
  const { workspaceId } = c.get('member');
  const user = c.get('user');
  const input = await parseBody(c, createSchema);
  await verifyTurnstile(config, input.turnstileToken, clientIp(c));
  if (!storage) {
    throw new AppError('STORAGE_NOT_CONFIGURED', 503, 'Armazenamento de arquivos não configurado.');
  }

  const quotas = await loadQuotas(c.get('deps').fs);
  let folderId = input.folderId ?? null;
  if (input.documentId) {
    const doc = (
      await db
        .select({ id: documents.id, folderId: documents.folderId })
        .from(documents)
        .where(and(eq(documents.id, input.documentId), eq(documents.workspaceId, workspaceId)))
        .limit(1)
    )[0];
    if (!doc) throw notFound();
    await assertFolderAccess(c, doc.folderId, 'edit');
    if ((await versionStats(db, doc.id)).count >= MAX_VERSIONS_PER_DOCUMENT) {
      throw new AppError('QUOTA_EXCEEDED', 429, 'Limite de versões do documento atingido.');
    }
    folderId = doc.folderId;
  }
  if (!input.documentId && folderId) await assertFolderAccess(c, folderId, 'edit');
  await assertQuota(db, quotas, workspaceId, user.id, input.size, !input.documentId);

  if (!input.allowDuplicate) {
    const dup = await findDuplicate(
      db,
      workspaceId,
      input.sha256,
      (await getFolderAccess(c)).hiddenIds,
    );
    if (dup) {
      throw new AppError('DUPLICATE_FILE', 409, 'Já existe um arquivo idêntico neste workspace.', {
        documentId: dup.documentId,
        name: dup.name,
      });
    }
  }

  if (!input.documentId && folderId) {
    const folder = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.id, folderId), eq(folders.workspaceId, workspaceId)))
      .limit(1);
    if (folder.length === 0) throw notFound();
  }

  const uploadId = crypto.randomUUID();
  const storageKey = `ws/${workspaceId}/${uploadId}`;
  const expiresAt = Date.now() + UPLOAD_URL_TTL_SECONDS * 1000;
  const signed = await storage.createUploadUrl({
    key: storageKey,
    contentType: input.mime,
    sha256Hex: input.sha256,
    expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
  });

  await runBatch(db, [
    db.insert(uploads).values({
      id: uploadId,
      workspaceId,
      folderId,
      documentId: input.documentId ?? null,
      userId: user.id,
      fileName: input.fileName,
      declaredMime: input.mime,
      declaredSize: input.size,
      sha256: input.sha256,
      storageKey,
      expiresAt,
    }),
    // A URL assinada nunca é registrada; só metadados.
    auditEntry(db, {
      userId: user.id,
      workspaceId,
      action: 'upload.requested',
      targetType: 'upload',
      targetId: uploadId,
      meta: { size: input.size, mime: input.mime },
    }),
  ]);

  return c.json(
    { uploadId, url: signed.url, method: signed.method, headers: signed.headers, expiresAt },
    201,
  );
});

uploadRoutes.post(
  '/:workspaceId/uploads/:uploadId/complete',
  requireWorkspacePermission('edit'),
  async (c) => {
    const { db, storage } = c.get('deps');
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    if (!storage) {
      throw new AppError(
        'STORAGE_NOT_CONFIGURED',
        503,
        'Armazenamento de arquivos não configurado.',
      );
    }

    const upload = (
      await db
        .select()
        .from(uploads)
        .where(
          and(
            eq(uploads.id, c.req.param('uploadId')),
            eq(uploads.workspaceId, workspaceId),
            eq(uploads.userId, user.id),
          ),
        )
        .limit(1)
    )[0];
    if (!upload) throw notFound();
    if (upload.status !== 'pending') throw new AppError('CONFLICT', 409, 'Upload já finalizado.');

    const reject = async (code: ErrorCode, reason: string, status: number): Promise<never> => {
      await storage.delete(upload.storageKey);
      await runBatch(db, [
        db
          .update(uploads)
          .set({ status: 'rejected', rejectReason: reason })
          .where(eq(uploads.id, upload.id)),
        auditEntry(db, {
          userId: user.id,
          workspaceId,
          action: 'upload.rejected',
          targetType: 'upload',
          targetId: upload.id,
          meta: { reason },
        }),
      ]);
      throw new AppError(code, status, 'Arquivo recusado e removido.');
    };

    if (Date.now() > upload.expiresAt) {
      return reject('CONFLICT', 'expired', 409);
    }

    const head = await storage.head(upload.storageKey);
    if (!head) throw new AppError('CONFLICT', 409, 'O arquivo ainda não foi enviado.');
    if (head.size !== upload.declaredSize) {
      return reject('FILE_CONTENT_MISMATCH', 'size_mismatch', 422);
    }

    const quotas = await loadQuotas(c.get('deps').fs);
    const headBytes = await storage.readRange(
      upload.storageKey,
      0,
      Math.min(HEAD_BYTES, head.size),
    );
    const tailLen = Math.min(TAIL_BYTES, head.size);
    const tailBytes = await storage.readRange(upload.storageKey, head.size - tailLen, tailLen);
    const check = validateUpload({
      declaredMime: upload.declaredMime,
      size: head.size,
      maxBytes: quotas.maxFileBytes,
      head: headBytes,
      tail: tailBytes,
    });
    if (!check.ok)
      return reject(check.code, check.code.toLowerCase(), FILE_ERROR_STATUS[check.code] ?? 422);

    await assertQuota(db, quotas, workspaceId, user.id, head.size, !upload.documentId);

    if (upload.documentId) {
      const doc = (
        await db
          .select({ id: documents.id, name: documents.name })
          .from(documents)
          .where(and(eq(documents.id, upload.documentId), eq(documents.workspaceId, workspaceId)))
          .limit(1)
      )[0];
      if (!doc) return reject('NOT_FOUND', 'document_missing', 404);
      const stats = await versionStats(db, doc.id);
      if (stats.count >= MAX_VERSIONS_PER_DOCUMENT) {
        return reject('QUOTA_EXCEEDED', 'version_limit', 429);
      }
      const newVersionId = crypto.randomUUID();
      const versionNumber = stats.max + 1;
      try {
        await runBatch(db, [
          db.insert(documentVersions).values({
            id: newVersionId,
            documentId: doc.id,
            workspaceId,
            versionNumber,
            storageKey: upload.storageKey,
            sizeBytes: head.size,
            mime: check.mime,
            sha256: upload.sha256,
            createdBy: user.id,
          }),
          db.insert(documentHashes).values({
            workspaceId,
            documentVersionId: newVersionId,
            sha256: upload.sha256,
            verifiedByStorage: storage.verifiesChecksumOnUpload,
          }),
          db
            .update(documents)
            .set({
              currentVersionId: newVersionId,
              mime: check.mime,
              status: 'needs_text',
              updatedAt: Date.now(),
            })
            .where(eq(documents.id, doc.id)),
          // Metadados da versão anterior ficam obsoletos até a nova extração.
          db.delete(documentMetadata).where(eq(documentMetadata.documentId, doc.id)),
          db
            .update(workspaces)
            .set({ storageBytesUsed: sql`${workspaces.storageBytesUsed} + ${head.size}` })
            .where(eq(workspaces.id, workspaceId)),
          db.update(uploads).set({ status: 'completed' }).where(eq(uploads.id, upload.id)),
          auditEntry(db, {
            userId: user.id,
            workspaceId,
            action: 'document.version_added',
            targetType: 'document',
            targetId: doc.id,
            meta: { versionNumber, size: head.size },
          }),
        ]);
      } catch (err) {
        // Duas conclusões simultâneas disputando o mesmo número de versão.
        if (err instanceof Error && /UNIQUE/i.test(`${err.message} ${String(err.cause ?? '')}`)) {
          throw new AppError(
            'CONFLICT',
            409,
            'Outra versão foi criada ao mesmo tempo. Tente de novo.',
          );
        }
        throw err;
      }
      return c.json(
        {
          document: { id: doc.id, name: doc.name, mime: check.mime, status: 'needs_text' },
          versionId: newVersionId,
          versionNumber,
        },
        201,
      );
    }

    const documentId = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    await runBatch(db, [
      db.insert(documents).values({
        id: documentId,
        workspaceId,
        folderId: upload.folderId,
        name: upload.fileName,
        mime: check.mime,
        status: 'needs_text',
        currentVersionId: versionId,
        createdBy: user.id,
      }),
      db.insert(documentVersions).values({
        id: versionId,
        documentId,
        workspaceId,
        versionNumber: 1,
        storageKey: upload.storageKey,
        sizeBytes: head.size,
        mime: check.mime,
        sha256: upload.sha256,
        createdBy: user.id,
      }),
      db.insert(documentHashes).values({
        workspaceId,
        documentVersionId: versionId,
        sha256: upload.sha256,
        verifiedByStorage: storage.verifiesChecksumOnUpload,
      }),
      db
        .update(workspaces)
        .set({
          storageBytesUsed: sql`${workspaces.storageBytesUsed} + ${head.size}`,
          documentCount: sql`${workspaces.documentCount} + 1`,
        })
        .where(eq(workspaces.id, workspaceId)),
      db.update(uploads).set({ status: 'completed' }).where(eq(uploads.id, upload.id)),
      auditEntry(db, {
        userId: user.id,
        workspaceId,
        action: 'upload.completed',
        targetType: 'document',
        targetId: documentId,
        meta: { size: head.size, mime: check.mime },
      }),
    ]);

    return c.json(
      {
        document: { id: documentId, name: upload.fileName, mime: check.mime, status: 'needs_text' },
        versionId,
        versionNumber: 1,
      },
      201,
    );
  },
);
