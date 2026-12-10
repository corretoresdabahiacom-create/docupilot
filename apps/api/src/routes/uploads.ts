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
import { assertFolderAccess, getFolderAccess } from '../access';
import { AppError, notFound } from '../errors';
import type { Firestore, Write } from '../firestore/client';
import { requireFirestore } from '../firestoreDeps';
import { clientIp, parseBody } from '../http';
import { requireAuth } from '../middleware/auth';
import { requireWorkspacePermission } from '../middleware/workspace';
import { loadQuotas } from '../quotas';
import {
  docPath,
  docsPath,
  getDocument,
  hashesPath,
  memberBytes,
  uploadPath,
  versionPath,
  wsCounters,
} from '../store/documents';
import { getFolder } from '../store/folders';
import { auditWrite } from '../store/identity';
import type { AppVariables } from '../types';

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
  fs: Firestore,
  quotas: Quotas,
  workspaceId: string,
  userId: string,
  size: number,
  newDocument = true,
): Promise<void> {
  const ws = await fs.get(`workspaces/${workspaceId}`);
  if (!ws) throw notFound();
  const used = (ws.storageBytesUsed as number) ?? 0;
  const docs = (ws.documentCount as number) ?? 0;
  // Total da plataforma: soma no servidor (agregação), sem ler workspace por workspace.
  const total = await fs.sum('workspaces', 'storageBytesUsed');
  const exceeded =
    size > quotas.maxFileBytes ||
    used + size > quotas.storageBytesPerWorkspace ||
    (newDocument && docs + 1 > quotas.documentsPerWorkspace) ||
    total + size > quotas.storageBytesGlobal;
  if (!exceeded && ws.isPersonal !== true) {
    await assertMemberQuota(fs, quotas, workspaceId, userId, size);
  }
  if (exceeded) {
    throw new AppError(
      size > quotas.maxFileBytes ? 'FILE_TOO_LARGE' : 'QUOTA_EXCEEDED',
      size > quotas.maxFileBytes ? 413 : 429,
      'Quota do plano gratuito excedida.',
    );
  }
}

/**
 * Cota por membro (Fase 7), só em workspace de empresa: bytes das versões enviadas pelo membro
 * (contador `bytesUploaded` no documento do membro) contra o limite dele (`quotaBytes` ou o padrão).
 */
async function assertMemberQuota(
  fs: Firestore,
  quotas: Quotas,
  workspaceId: string,
  userId: string,
  size: number,
): Promise<void> {
  const member = await fs.get(`workspaces/${workspaceId}/members/${userId}`);
  const limit = (member?.quotaBytes as number | null | undefined) ?? quotas.storageBytesPerMember;
  const used = (member?.bytesUploaded as number | undefined) ?? 0;
  if (used + size > limit) {
    throw new AppError('QUOTA_EXCEEDED', 429, 'A cota de armazenamento do membro foi excedida.', {
      scope: 'member',
    });
  }
}

/** Documento do workspace que já tem versão com este SHA-256 (duplicado exato). */
async function findDuplicate(
  fs: Firestore,
  workspaceId: string,
  sha256: string,
  hiddenFolderIds: string[] = [],
) {
  const hashes = await fs.query(hashesPath(workspaceId), {
    where: [{ field: 'sha256', op: '==', value: sha256 }],
    limit: 20,
  });
  for (const h of hashes) {
    const doc = await getDocument(fs, workspaceId, h.data.documentId as string);
    if (doc && !(doc.folderId && hiddenFolderIds.includes(doc.folderId))) {
      return { documentId: doc.id, name: doc.name };
    }
  }
  return undefined;
}

uploadRoutes.post(
  '/:workspaceId/uploads/precheck',
  requireWorkspacePermission('edit'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const input = await parseBody(c, uploadPrecheckSchema);
    if (input.folderId) await assertFolderAccess(c, input.folderId, 'edit');
    const hidden = (await getFolderAccess(c)).hiddenIds;
    const duplicate = await findDuplicate(fs, workspaceId, input.sha256, hidden);
    const same = (
      await fs.query(docsPath(workspaceId), {
        where: [
          { field: 'name', op: '==', value: input.fileName },
          { field: 'folderId', op: '==', value: input.folderId ?? null },
        ],
        limit: 1,
      })
    )[0];
    const sameName = same ? { documentId: same.id, name: same.data.name as string } : null;
    return c.json({
      duplicate: duplicate ?? null,
      // Mesmo nome com conteúdo diferente: o cliente pode oferecer "enviar como nova versão".
      sameName: sameName && sameName.documentId !== duplicate?.documentId ? sameName : null,
    });
  },
);

uploadRoutes.post('/:workspaceId/uploads', requireWorkspacePermission('edit'), async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { storage, config } = c.get('deps');
  const { workspaceId } = c.get('member');
  const user = c.get('user');
  const input = await parseBody(c, createSchema);
  await verifyTurnstile(config, input.turnstileToken, clientIp(c));
  if (!storage) {
    throw new AppError('STORAGE_NOT_CONFIGURED', 503, 'Armazenamento de arquivos não configurado.');
  }

  const quotas = await loadQuotas(fs);
  let folderId = input.folderId ?? null;
  if (input.documentId) {
    const doc = await getDocument(fs, workspaceId, input.documentId);
    if (!doc) throw notFound();
    await assertFolderAccess(c, doc.folderId, 'edit');
    if (doc.versionCount >= MAX_VERSIONS_PER_DOCUMENT) {
      throw new AppError('QUOTA_EXCEEDED', 429, 'Limite de versões do documento atingido.');
    }
    folderId = doc.folderId;
  }
  if (!input.documentId && folderId) await assertFolderAccess(c, folderId, 'edit');
  await assertQuota(fs, quotas, workspaceId, user.id, input.size, !input.documentId);

  if (!input.allowDuplicate) {
    const dup = await findDuplicate(
      fs,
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
    if (!(await getFolder(fs, workspaceId, folderId))) throw notFound();
  }

  const uploadId = crypto.randomUUID();
  const storageKey = `ws/${workspaceId}/${uploadId}`;
  const now = Date.now();
  const expiresAt = now + UPLOAD_URL_TTL_SECONDS * 1000;
  const signed = await storage.createUploadUrl({
    key: storageKey,
    contentType: input.mime,
    sha256Hex: input.sha256,
    expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
  });

  await fs.commit([
    {
      op: 'create',
      path: uploadPath(workspaceId, uploadId),
      data: {
        folderId,
        documentId: input.documentId ?? null,
        userId: user.id,
        fileName: input.fileName,
        declaredMime: input.mime,
        declaredSize: input.size,
        sha256: input.sha256,
        storageKey,
        status: 'pending',
        rejectReason: null,
        expiresAt,
        createdAt: now,
      },
    },
    // A URL assinada nunca é registrada; só metadados.
    auditWrite(
      {
        userId: user.id,
        workspaceId,
        action: 'upload.requested',
        targetType: 'upload',
        targetId: uploadId,
        meta: { size: input.size, mime: input.mime },
      },
      now,
    ),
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
    const fs = requireFirestore(c.get('deps'));
    const { storage } = c.get('deps');
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    if (!storage) {
      throw new AppError(
        'STORAGE_NOT_CONFIGURED',
        503,
        'Armazenamento de arquivos não configurado.',
      );
    }

    const uploadId = c.req.param('uploadId');
    const raw = await fs.get(uploadPath(workspaceId, uploadId));
    if (!raw || raw.userId !== user.id) throw notFound();
    const upload = {
      id: uploadId,
      folderId: (raw.folderId as string | null) ?? null,
      documentId: (raw.documentId as string | null) ?? null,
      fileName: raw.fileName as string,
      declaredMime: raw.declaredMime as string,
      declaredSize: raw.declaredSize as number,
      sha256: raw.sha256 as string,
      storageKey: raw.storageKey as string,
      status: raw.status as string,
      expiresAt: raw.expiresAt as number,
    };
    if (upload.status !== 'pending') throw new AppError('CONFLICT', 409, 'Upload já finalizado.');

    const reject = async (code: ErrorCode, reason: string, status: number): Promise<never> => {
      await storage.delete(upload.storageKey);
      await fs.commit([
        {
          op: 'update',
          path: uploadPath(workspaceId, upload.id),
          data: { status: 'rejected', rejectReason: reason },
        },
        auditWrite({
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

    const quotas = await loadQuotas(fs);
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

    await assertQuota(fs, quotas, workspaceId, user.id, head.size, !upload.documentId);

    const now = Date.now();
    const hashDoc = (versionId: string, documentId: string) => ({
      op: 'create' as const,
      path: `${hashesPath(workspaceId)}/${versionId}`,
      data: {
        sha256: upload.sha256,
        simhash: null,
        documentId,
        versionId,
        verifiedByStorage: storage.verifiesChecksumOnUpload,
        createdAt: now,
      },
    });
    const versionData = {
      sizeBytes: head.size,
      mime: check.mime,
      sha256: upload.sha256,
      storageKey: upload.storageKey,
      createdBy: user.id,
      createdAt: now,
      pagesStored: 0,
      charsStored: 0,
    };

    if (upload.documentId) {
      const documentId = upload.documentId;
      const newVersionId = crypto.randomUUID();
      // Número da versão, limite e "upload ainda pendente" conferidos na mesma transação:
      // duas conclusões simultâneas nunca repetem o número nem aplicam o mesmo upload duas vezes.
      const out = await fs.transaction(async (tx) => {
        const doc = await tx.get(docPath(workspaceId, documentId));
        const up = await tx.get(uploadPath(workspaceId, upload.id));
        if (!doc) return { missing: true as const };
        if (!up || up.status !== 'pending') {
          throw new AppError('CONFLICT', 409, 'Upload já finalizado.');
        }
        if (((doc.versionCount as number) ?? 0) >= MAX_VERSIONS_PER_DOCUMENT) {
          return { limit: true as const };
        }
        const versionNumber = ((doc.lastVersionNumber as number) ?? 0) + 1;
        const writes: Write[] = [
          {
            op: 'create',
            path: versionPath(workspaceId, documentId, newVersionId),
            data: { ...versionData, versionNumber },
          },
          hashDoc(newVersionId, documentId),
          {
            op: 'update',
            path: docPath(workspaceId, documentId),
            data: {
              currentVersionId: newVersionId,
              mime: check.mime,
              status: 'needs_text',
              sizeBytes: head.size,
              sha256: upload.sha256,
              simhash: null,
              versionCount: ((doc.versionCount as number) ?? 0) + 1,
              lastVersionNumber: versionNumber,
              // Metadados da versão anterior ficam obsoletos até a nova extração.
              metadata: null,
              updatedAt: now,
            },
          },
          ...wsCounters(workspaceId, { storageBytesUsed: head.size }),
          ...memberBytes(workspaceId, user.id, head.size),
          { op: 'update', path: uploadPath(workspaceId, upload.id), data: { status: 'completed' } },
          auditWrite(
            {
              userId: user.id,
              workspaceId,
              action: 'document.version_added',
              targetType: 'document',
              targetId: documentId,
              meta: { versionNumber, size: head.size },
            },
            now,
          ),
        ];
        for (const w of writes) tx.write(w);
        return { versionNumber, name: doc.name as string };
      });
      if ('missing' in out) return reject('NOT_FOUND', 'document_missing', 404);
      if ('limit' in out) return reject('QUOTA_EXCEEDED', 'version_limit', 429);
      return c.json(
        {
          document: { id: documentId, name: out.name, mime: check.mime, status: 'needs_text' },
          versionId: newVersionId,
          versionNumber: out.versionNumber,
        },
        201,
      );
    }

    const documentId = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    await fs.transaction(async (tx) => {
      const up = await tx.get(uploadPath(workspaceId, upload.id));
      if (!up || up.status !== 'pending')
        throw new AppError('CONFLICT', 409, 'Upload já finalizado.');
      const writes: Write[] = [
        {
          op: 'create',
          path: docPath(workspaceId, documentId),
          data: {
            docId: documentId,
            folderId: upload.folderId,
            name: upload.fileName,
            mime: check.mime,
            status: 'needs_text',
            currentVersionId: versionId,
            createdBy: user.id,
            createdAt: now,
            updatedAt: now,
            sizeBytes: head.size,
            sha256: upload.sha256,
            simhash: null,
            versionCount: 1,
            lastVersionNumber: 1,
            metadata: null,
            analysis: null,
          },
        },
        {
          op: 'create',
          path: versionPath(workspaceId, documentId, versionId),
          data: { ...versionData, versionNumber: 1 },
        },
        hashDoc(versionId, documentId),
        ...wsCounters(workspaceId, { storageBytesUsed: head.size, documentCount: 1 }),
        ...memberBytes(workspaceId, user.id, head.size),
        { op: 'update', path: uploadPath(workspaceId, upload.id), data: { status: 'completed' } },
        auditWrite(
          {
            userId: user.id,
            workspaceId,
            action: 'upload.completed',
            targetType: 'document',
            targetId: documentId,
            meta: { size: head.size, mime: check.mime },
          },
          now,
        ),
      ];
      for (const w of writes) tx.write(w);
    });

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
