import { Hono } from 'hono';
import {
  detectTextGarbage,
  documentPatchSchema,
  DOWNLOAD_URL_TTL_SECONDS,
  extractionCompleteSchema,
  MAX_CHARS_PER_REQUEST,
  MAX_PAGES_PER_REQUEST,
  pagesUploadSchema,
  sanitizeText,
} from '@docupilot/shared';
import { assertFolderAccess, getFolderAccess, loadAccessibleDocument } from '../access';
import { deleteDocumentCascade } from '../documentOps';
import { AppError, notFound } from '../errors';
import type { Firestore, Write } from '../firestore/client';
import { requireFirestore } from '../firestoreDeps';
import { parseBody } from '../http';
import { requireAuth } from '../middleware/auth';
import { requireWorkspacePermission } from '../middleware/workspace';
import { loadQuotas } from '../quotas';
import {
  deleteWhere,
  docPath,
  docsPath,
  getVersion,
  hashesPath,
  listVersions,
  memberBytes,
  pagePath,
  pagesPath,
  toDocRow,
  usageAmount,
  usageIncrement,
  versionPath,
  wsCounters,
} from '../store/documents';
import { getFolder } from '../store/folders';
import { auditWrite } from '../store/identity';
import { searchKeys } from '../store/searchIndex';
import type { AppVariables } from '../types';
import { hasActiveConsent } from './consents';

export const documentRoutes = new Hono<{ Variables: AppVariables }>();
documentRoutes.use('*', requireAuth);

async function loadVersion(fs: Firestore, ws: string, documentId: string, versionId: string) {
  const v = await getVersion(fs, ws, documentId, versionId);
  if (!v) throw notFound();
  return v;
}

const DEFAULT_META = { language: null, pageCount: null, pageKind: 'page', extractedBy: null };

// ---------- listagem e detalhe ----------

documentRoutes.get('/:workspaceId/documents', requireWorkspacePermission('read'), async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { workspaceId } = c.get('member');
  const folder = c.req.query('folderId');
  const access = await getFolderAccess(c);
  if (folder && folder !== 'all' && folder !== 'root') await assertFolderAccess(c, folder, 'read');
  const hidden = new Set(access.hiddenIds);
  const rows = await fs.query(docsPath(workspaceId), {
    ...(!folder || folder === 'all'
      ? {}
      : {
          where: [
            { field: 'folderId', op: '==' as const, value: folder === 'root' ? null : folder },
          ],
        }),
    orderBy: [{ field: 'updatedAt', dir: 'desc' }],
    limit: 200,
  });
  const documents = rows
    .map((r) => toDocRow(workspaceId, r.id, r.data))
    .filter((d) => !d.folderId || !hidden.has(d.folderId))
    .map((d) => ({
      id: d.id,
      name: d.name,
      mime: d.mime,
      status: d.status,
      folderId: d.folderId,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      sizeBytes: d.sizeBytes,
    }));
  return c.json({ documents });
});

documentRoutes.get(
  '/:workspaceId/documents/:documentId',
  requireWorkspacePermission('read'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const doc = await loadAccessibleDocument(c, c.req.param('documentId'));
    const versions = (await listVersions(fs, workspaceId, doc.id)).map((v) => ({
      id: v.id,
      versionNumber: v.versionNumber,
      sizeBytes: v.sizeBytes,
      mime: v.mime,
      sha256: v.sha256,
      createdAt: v.createdAt,
    }));
    let pagesStored = 0;
    let lastStoredPage = 0;
    if (doc.currentVersionId) {
      const cur = await getVersion(fs, workspaceId, doc.id, doc.currentVersionId);
      pagesStored = cur?.pagesStored ?? 0;
      const last = await fs.query(pagesPath(workspaceId), {
        where: [{ field: 'versionId', op: '==', value: doc.currentVersionId }],
        orderBy: [{ field: 'pageNumber', dir: 'desc' }],
        limit: 1,
      });
      lastStoredPage = (last[0]?.data.pageNumber as number | undefined) ?? 0;
    }
    return c.json({
      pagesStored,
      lastStoredPage,
      document: {
        id: doc.id,
        name: doc.name,
        mime: doc.mime,
        status: doc.status,
        folderId: doc.folderId,
        currentVersionId: doc.currentVersionId,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      },
      versions,
      metadata: doc.metadata,
    });
  },
);

documentRoutes.patch(
  '/:workspaceId/documents/:documentId',
  requireWorkspacePermission('edit'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    const input = await parseBody(c, documentPatchSchema);
    const doc = await loadAccessibleDocument(c, c.req.param('documentId'));
    if (input.folderId) {
      if (!(await getFolder(fs, workspaceId, input.folderId))) throw notFound();
      // Mover para uma pasta restrita exige poder editar nela (a origem já foi checada).
      await assertFolderAccess(c, input.folderId, 'edit');
    }
    const name = input.name ?? doc.name;
    const folderId = input.folderId === undefined ? doc.folderId : input.folderId;
    const now = Date.now();
    await fs.commit([
      {
        op: 'update',
        path: docPath(workspaceId, doc.id),
        data: { name, folderId, updatedAt: now },
      },
      auditWrite(
        {
          userId: user.id,
          workspaceId,
          action: 'document.updated',
          targetType: 'document',
          targetId: doc.id,
        },
        now,
      ),
    ]);
    return c.json({ document: { id: doc.id, name, folderId } });
  },
);

// ---------- exclusão ----------

documentRoutes.delete(
  '/:workspaceId/documents/:documentId',
  requireWorkspacePermission('delete'),
  async (c) => {
    const { storage } = c.get('deps');
    const doc = await loadAccessibleDocument(c, c.req.param('documentId'));
    const { storageCleaned } = await deleteDocumentCascade(
      requireFirestore(c.get('deps')),
      storage,
      doc,
      { userId: c.get('user').id, action: 'document.deleted' },
    );
    return c.json({ ok: true, storageCleaned });
  },
);

// ---------- download e páginas ----------

documentRoutes.get(
  '/:workspaceId/documents/:documentId/download-url',
  requireWorkspacePermission('read'),
  async (c) => {
    const { storage } = c.get('deps');
    const { workspaceId } = c.get('member');
    if (!storage) {
      throw new AppError(
        'STORAGE_NOT_CONFIGURED',
        503,
        'Armazenamento de arquivos não configurado.',
      );
    }
    const doc = await loadAccessibleDocument(c, c.req.param('documentId'));
    const versionId = c.req.query('versionId') ?? doc.currentVersionId;
    if (!versionId) throw notFound();
    const version = await loadVersion(
      requireFirestore(c.get('deps')),
      workspaceId,
      doc.id,
      versionId,
    );
    const url = await storage.createDownloadUrl(version.storageKey, DOWNLOAD_URL_TTL_SECONDS);
    return c.json({
      url,
      fileName: doc.name,
      mime: version.mime,
      sizeBytes: version.sizeBytes,
      expiresInSeconds: DOWNLOAD_URL_TTL_SECONDS,
    });
  },
);

documentRoutes.get(
  '/:workspaceId/documents/:documentId/pages',
  requireWorkspacePermission('read'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const doc = await loadAccessibleDocument(c, c.req.param('documentId'));
    const versionId = c.req.query('versionId') ?? doc.currentVersionId;
    if (!versionId) return c.json({ pages: [], hasMore: false });
    await loadVersion(fs, workspaceId, doc.id, versionId);
    const from = Math.max(1, Number(c.req.query('from') ?? 1) || 1);
    const rows = await fs.query(pagesPath(workspaceId), {
      where: [
        { field: 'versionId', op: '==', value: versionId },
        { field: 'pageNumber', op: '>=', value: from },
      ],
      orderBy: [{ field: 'pageNumber' }],
      limit: MAX_PAGES_PER_REQUEST + 1,
    });
    return c.json({
      pages: rows
        .slice(0, MAX_PAGES_PER_REQUEST)
        .map((r) => ({ pageNumber: r.data.pageNumber as number, text: r.data.text as string })),
      hasMore: rows.length > MAX_PAGES_PER_REQUEST,
    });
  },
);

// ---------- versões ----------

documentRoutes.post(
  '/:workspaceId/documents/:documentId/versions/:versionId/current',
  requireWorkspacePermission('edit'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    const doc = await loadAccessibleDocument(c, c.req.param('documentId'));
    const version = await loadVersion(fs, workspaceId, doc.id, c.req.param('versionId'));
    if (version.id === doc.currentVersionId) return c.json({ status: doc.status });

    const pages = version.pagesStored;
    const status = pages > 0 ? 'extracted' : 'needs_text';
    const hash = await fs.get(`${hashesPath(workspaceId)}/${version.id}`);
    const now = Date.now();
    await fs.commit([
      {
        op: 'update',
        path: docPath(workspaceId, doc.id),
        data: {
          currentVersionId: version.id,
          mime: version.mime,
          status,
          sizeBytes: version.sizeBytes,
          sha256: version.sha256,
          simhash: (hash?.simhash as string | null | undefined) ?? null,
          metadata:
            pages > 0
              ? {
                  ...DEFAULT_META,
                  ...(doc.metadata ?? {}),
                  pageCount: pages,
                  textCharCount: version.charsStored,
                }
              : null,
          updatedAt: now,
        },
      },
      auditWrite(
        {
          userId: user.id,
          workspaceId,
          action: 'document.version_restored',
          targetType: 'document',
          targetId: doc.id,
          meta: { versionNumber: version.versionNumber },
        },
        now,
      ),
    ]);
    return c.json({ status });
  },
);

documentRoutes.delete(
  '/:workspaceId/documents/:documentId/versions/:versionId',
  requireWorkspacePermission('delete'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { storage } = c.get('deps');
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    const doc = await loadAccessibleDocument(c, c.req.param('documentId'));
    const version = await loadVersion(fs, workspaceId, doc.id, c.req.param('versionId'));
    if (version.id === doc.currentVersionId) {
      throw new AppError('CONFLICT', 409, 'A versão atual não pode ser excluída.');
    }
    await fs.commit([
      { op: 'delete', path: versionPath(workspaceId, doc.id, version.id) },
      { op: 'delete', path: `${hashesPath(workspaceId)}/${version.id}` },
      { op: 'increment', path: docPath(workspaceId, doc.id), field: 'versionCount', by: -1 },
      ...wsCounters(workspaceId, {
        storageBytesUsed: -version.sizeBytes,
        textCharsUsed: -version.charsStored,
      }),
      ...memberBytes(workspaceId, version.createdBy, -version.sizeBytes),
      auditWrite({
        userId: user.id,
        workspaceId,
        action: 'document.version_deleted',
        targetType: 'document',
        targetId: doc.id,
        meta: { versionNumber: version.versionNumber },
      }),
    ]);
    await deleteWhere(fs, pagesPath(workspaceId), [
      { field: 'versionId', op: '==', value: version.id },
    ]);
    if (storage) {
      try {
        await storage.delete(version.storageKey);
      } catch {
        console.error('storage cleanup failed');
      }
    }
    return c.json({ ok: true });
  },
);

// ---------- extração (texto vindo do navegador) ----------

documentRoutes.put(
  '/:workspaceId/documents/:documentId/versions/:versionId/pages',
  requireWorkspacePermission('edit'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    const input = await parseBody(c, pagesUploadSchema);
    const doc = await loadAccessibleDocument(c, c.req.param('documentId'));
    const version = await loadVersion(fs, workspaceId, doc.id, c.req.param('versionId'));
    if (version.id !== doc.currentVersionId) {
      throw new AppError('CONFLICT', 409, 'Só a versão atual recebe texto extraído.');
    }
    if (
      input.extractedBy === 'client_ocr' &&
      !(await hasActiveConsent(fs, user.id, 'browser_ocr'))
    ) {
      throw new AppError('CONSENT_REQUIRED', 403, 'Consentimento para OCR no navegador ausente.');
    }

    const numbers = input.pages.map((p) => p.pageNumber);
    if (new Set(numbers).size !== numbers.length) {
      throw new AppError('VALIDATION_ERROR', 400, 'Números de página repetidos no lote.');
    }
    // O servidor nunca confia no texto: higieniza e confere o tamanho total.
    const pages = input.pages.map((p) => {
      const text = sanitizeText(p.text);
      return { pageNumber: p.pageNumber, text, charCount: text.length };
    });
    const nonEmpty = pages.filter((p) => p.text.trim().length > 0);
    const newChars = nonEmpty.reduce((n, p) => n + p.charCount, 0);
    if (newChars > MAX_CHARS_PER_REQUEST) {
      throw new AppError('VALIDATION_ERROR', 400, 'Lote de texto grande demais.');
    }
    if (input.extractedBy === 'client' && newChars >= 50) {
      const verdict = detectTextGarbage(nonEmpty.map((p) => p.text).join('\n'));
      // Só os sinais inequívocos são recusados aqui; o limiar subjetivo fica no cliente.
      if (verdict.reason === 'replacement_chars' || verdict.reason === 'private_use') {
        throw new AppError('VALIDATION_ERROR', 400, 'O texto enviado parece corrompido.');
      }
    }

    const quotas = await loadQuotas(fs);
    if ((await usageAmount(fs, workspaceId, 'extractions')) >= quotas.extractionsPerMonth) {
      throw new AppError('QUOTA_EXCEEDED', 429, 'Limite mensal de extrações atingido.');
    }

    // Leitura do que já existe + quota + escrita na mesma transação: dois lotes simultâneos não
    // estouram o limite nem corrompem os contadores.
    await fs.transaction(async (tx) => {
      const ws = await tx.get(`workspaces/${workspaceId}`);
      if (!ws) throw notFound();
      const old = await Promise.all(
        numbers.map(async (n) => ({ n, d: await tx.get(pagePath(workspaceId, version.id, n)) })),
      );
      const oldChars = old.reduce((s, o) => s + ((o.d?.charCount as number | undefined) ?? 0), 0);
      const oldCount = old.filter((o) => o.d).length;
      if (
        ((ws.textCharsUsed as number) ?? 0) - oldChars + newChars >
        quotas.textCharsPerWorkspace
      ) {
        throw new AppError(
          'QUOTA_EXCEEDED',
          429,
          'Limite de texto indexado do workspace atingido.',
        );
      }
      const keep = new Set(nonEmpty.map((p) => p.pageNumber));
      const writes: Write[] = [
        ...old
          .filter((o) => o.d && !keep.has(o.n))
          .map((o): Write => ({ op: 'delete', path: pagePath(workspaceId, version.id, o.n) })),
        ...nonEmpty.map((p): Write => ({
          op: 'set',
          path: pagePath(workspaceId, version.id, p.pageNumber),
          data: {
            documentId: doc.id,
            versionId: version.id,
            pageNumber: p.pageNumber,
            text: p.text,
            charCount: p.charCount,
            keys: searchKeys(p.text),
          },
        })),
        ...wsCounters(workspaceId, { textCharsUsed: newChars - oldChars }),
        {
          op: 'increment',
          path: versionPath(workspaceId, doc.id, version.id),
          field: 'pagesStored',
          by: nonEmpty.length - oldCount,
        },
        {
          op: 'increment',
          path: versionPath(workspaceId, doc.id, version.id),
          field: 'charsStored',
          by: newChars - oldChars,
        },
      ];
      for (const w of writes) tx.write(w);
    });
    return c.json({ stored: nonEmpty.length });
  },
);

documentRoutes.post(
  '/:workspaceId/documents/:documentId/versions/:versionId/extraction/complete',
  requireWorkspacePermission('edit'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    const input = await parseBody(c, extractionCompleteSchema);
    const doc = await loadAccessibleDocument(c, c.req.param('documentId'));
    const version = await loadVersion(fs, workspaceId, doc.id, c.req.param('versionId'));
    if (version.id !== doc.currentVersionId) {
      throw new AppError('CONFLICT', 409, 'Só a versão atual pode ser finalizada.');
    }
    const now = Date.now();

    if (input.status !== 'extracted') {
      // Sem texto aproveitável: descarta páginas parciais e registra o estado.
      await fs.commit([
        ...wsCounters(workspaceId, { textCharsUsed: -version.charsStored }),
        {
          op: 'update',
          path: versionPath(workspaceId, doc.id, version.id),
          data: { pagesStored: 0, charsStored: 0 },
        },
        {
          op: 'update',
          path: docPath(workspaceId, doc.id),
          data: {
            status: input.status,
            updatedAt: now,
            metadata: {
              language: null,
              pageCount: input.pageCount ?? null,
              pageKind: input.pageKind,
              extractedBy: null,
              textCharCount: 0,
            },
          },
        },
        auditWrite(
          {
            userId: user.id,
            workspaceId,
            action: `extraction.${input.status}`,
            targetType: 'document',
            targetId: doc.id,
          },
          now,
        ),
      ]);
      await deleteWhere(fs, pagesPath(workspaceId), [
        { field: 'versionId', op: '==', value: version.id },
      ]);
      return c.json({ status: input.status });
    }

    if (
      input.extractedBy === 'client_ocr' &&
      !(await hasActiveConsent(fs, user.id, 'browser_ocr'))
    ) {
      throw new AppError('CONSENT_REQUIRED', 403, 'Consentimento para OCR no navegador ausente.');
    }
    const stored = version.pagesStored;
    const chars = version.charsStored;
    if (stored === 0) {
      throw new AppError('VALIDATION_ERROR', 400, 'Nenhum texto foi enviado para esta versão.');
    }
    const pageCount = Math.max(input.pageCount ?? 0, stored);
    await fs.commit([
      {
        op: 'update',
        path: docPath(workspaceId, doc.id),
        data: {
          status: 'extracted',
          updatedAt: now,
          metadata: {
            language: input.language ?? null,
            pageCount,
            pageKind: input.pageKind,
            extractedBy: input.extractedBy,
            textCharCount: chars,
          },
        },
      },
      usageIncrement(workspaceId, 'extractions'),
      auditWrite(
        {
          userId: user.id,
          workspaceId,
          action: 'extraction.completed',
          targetType: 'document',
          targetId: doc.id,
          meta: { pages: stored, chars, by: input.extractedBy },
        },
        now,
      ),
    ]);
    return c.json({ status: 'extracted', pageCount, textCharCount: chars });
  },
);
