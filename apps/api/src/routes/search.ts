/**
 * Busca (Fase 9): índice próprio sobre o Firestore (ver `store/searchIndex.ts`). Candidatas por
 * `array-contains` na chave do termo mais longo; conferência exata e ranking na memória; só páginas
 * da versão atual de cada documento. A resposta mantém `mode: 'fts'`.
 */
import { Hono } from 'hono';
import { extractTokens, searchQuerySchema, SNIPPET_CLOSE, SNIPPET_OPEN } from '@docupilot/shared';
import { AppError } from '../errors';
import { getFolderAccess } from '../access';
import { requireFirestore } from '../firestoreDeps';
import { requireAuth } from '../middleware/auth';
import { requireWorkspacePermission } from '../middleware/workspace';
import { listDocuments, pagesPath } from '../store/documents';
import { fold, queryKey, scorePage } from '../store/searchIndex';
import type { AppVariables } from '../types';

export const searchRoutes = new Hono<{ Variables: AppVariables }>();
searchRoutes.use('*', requireAuth);

export interface SearchHit {
  documentId: string;
  documentName: string;
  folderId: string | null;
  pageNumber: number;
  pageKind: string;
  snippet: string;
}

const WORD_CHAR = /[\p{L}\p{N}]/u;
const MAX_CANDIDATES = 1000;

/** Trecho de ~120 caracteres ao redor da primeira ocorrência, com os termos marcados. */
export function buildSnippet(text: string, tokens: string[]): string {
  const lower = fold(text);
  let first = -1;
  for (const t of tokens) {
    const i = lower.indexOf(fold(t));
    if (i !== -1 && (first === -1 || i < first)) first = i;
  }
  const start = Math.max(0, (first === -1 ? 0 : first) - 50);
  const end = Math.min(text.length, start + 140);
  let out = text.slice(start, end).replace(/\s+/g, ' ');
  // Marca por posição no texto sem acento (mesmo tamanho do original), preservando o original.
  const folded = fold(out);
  const marks: Array<[number, number]> = [];
  for (const t of tokens) {
    const ft = fold(t);
    if (!ft) continue;
    for (let i = folded.indexOf(ft); i !== -1; i = folded.indexOf(ft, i + ft.length)) {
      // Só início de palavra (a busca é por prefixo) e marca a palavra inteira.
      if (i > 0 && WORD_CHAR.test(folded[i - 1] ?? '')) continue;
      let e = i + ft.length;
      while (e < folded.length && WORD_CHAR.test(folded[e] ?? '')) e++;
      marks.push([i, e]);
    }
  }
  marks.sort((x, y) => x[0] - y[0]);
  let result = '';
  let cursor = 0;
  for (const [a, b] of marks) {
    if (a < cursor) continue;
    result += `${out.slice(cursor, a)}${SNIPPET_OPEN}${out.slice(a, b)}${SNIPPET_CLOSE}`;
    cursor = b;
  }
  out = result + out.slice(cursor);
  return `${start > 0 ? '…' : ''}${out}${end < text.length ? '…' : ''}`;
}

searchRoutes.get('/:workspaceId/search', requireWorkspacePermission('read'), async (c) => {
  const parsed = searchQuerySchema.safeParse(c.req.query());
  const tokens = parsed.success ? extractTokens(parsed.data.q) : [];
  if (!parsed.success || tokens.length === 0) {
    throw new AppError('VALIDATION_ERROR', 400, 'Consulta de busca inválida.');
  }
  const fs = requireFirestore(c.get('deps'));
  const workspaceId = c.get('member').workspaceId;
  const hidden = new Set((await getFolderAccess(c)).hiddenIds);
  const { folderId, documentId, limit, offset } = parsed.data;

  const key = queryKey([...tokens].sort((x, y) => y.length - x.length)[0]!);
  const candidates = await fs.query(pagesPath(workspaceId), {
    where: [
      { field: 'keys', op: 'array-contains', value: key },
      ...(documentId ? [{ field: 'documentId', op: '==' as const, value: documentId }] : []),
    ],
    limit: MAX_CANDIDATES,
  });
  const docs = new Map((await listDocuments(fs, workspaceId)).map((d) => [d.id, d]));

  const scored: Array<{ hit: SearchHit; score: number; text: string }> = [];
  for (const r of candidates) {
    const d = docs.get(r.data.documentId as string);
    if (!d || d.currentVersionId !== r.data.versionId) continue;
    if (d.folderId && hidden.has(d.folderId)) continue;
    if (folderId && (folderId === 'root' ? d.folderId !== null : d.folderId !== folderId)) continue;
    const text = r.data.text as string;
    const score = scorePage(text, tokens);
    if (score === 0) continue;
    scored.push({
      score,
      text,
      hit: {
        documentId: d.id,
        documentName: d.name,
        folderId: d.folderId,
        pageNumber: r.data.pageNumber as number,
        pageKind: d.metadata?.pageKind ?? 'page',
        snippet: '',
      },
    });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.hit.documentName.localeCompare(b.hit.documentName) ||
      a.hit.pageNumber - b.hit.pageNumber,
  );
  const page = scored.slice(offset, offset + limit);
  const results = page.map((x) => ({ ...x.hit, snippet: buildSnippet(x.text, tokens) }));
  return c.json({ mode: 'fts', hasMore: scored.length > offset + limit, results });
});
