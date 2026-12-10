/**
 * Documentos no Firestore (Fase 9).
 *
 *  workspaces/{ws}/documents/{id}                      → documento + metadados + resumo da análise
 *  workspaces/{ws}/documents/{id}/versions/{vid}       → versão (arquivo no armazenamento de objetos)
 *  workspaces/{ws}/documents/{id}/fields/{runId__fid}  → campo extraído + fontes (da análise `runId`)
 *  workspaces/{ws}/documents/{id}/findings/{runId__n}  → inconsistência (da análise `runId`)
 *  workspaces/{ws}/pages/{vid__000001}                 → texto de uma página + chaves de busca
 *  workspaces/{ws}/hashes/{vid}                        → sha256/simhash da versão (duplicados)
 *  workspaces/{ws}/uploads/{id}                        → upload em andamento
 *  workspaces/{ws}/usage/{metric}__{YYYY-MM}           → { amount } (extrações/análises/gerados)
 * Contadores do workspace (`storageBytesUsed`, `documentCount`, `textCharsUsed`) e o uso por
 * membro (`workspaces/{ws}/members/{uid}.bytesUploaded`) são atualizados com incremento atômico
 * no mesmo lote da escrita que os altera.
 */
import type { Doc, Firestore, Write } from '../firestore/client';

export const docsPath = (ws: string) => `workspaces/${ws}/documents`;
export const docPath = (ws: string, id: string) => `${docsPath(ws)}/${id}`;
export const versionsPath = (ws: string, docId: string) => `${docPath(ws, docId)}/versions`;
export const versionPath = (ws: string, docId: string, vid: string) =>
  `${versionsPath(ws, docId)}/${vid}`;
export const fieldsPath = (ws: string, docId: string) => `${docPath(ws, docId)}/fields`;
export const findingsPath = (ws: string, docId: string) => `${docPath(ws, docId)}/findings`;
export const pagesPath = (ws: string) => `workspaces/${ws}/pages`;
export const pagePath = (ws: string, vid: string, n: number) =>
  `${pagesPath(ws)}/${vid}__${String(n).padStart(6, '0')}`;
export const hashesPath = (ws: string) => `workspaces/${ws}/hashes`;
export const uploadPath = (ws: string, id: string) => `workspaces/${ws}/uploads/${id}`;
export const usagePath = (ws: string, metric: string, period: string) =>
  `workspaces/${ws}/usage/${metric}__${period}`;

export const monthPeriod = () => new Date().toISOString().slice(0, 7);

export interface DocMetadata {
  language: string | null;
  pageCount: number | null;
  pageKind: string;
  extractedBy: string | null;
  textCharCount: number | null;
}

export interface DocRow {
  id: string;
  workspaceId: string;
  folderId: string | null;
  name: string;
  mime: string;
  status: string;
  currentVersionId: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  sizeBytes: number;
  sha256: string | null;
  simhash: string | null;
  versionCount: number;
  lastVersionNumber: number;
  metadata: DocMetadata | null;
  analysis: Record<string, unknown> | null;
}

export function toDocRow(workspaceId: string, id: string, d: Doc): DocRow {
  return {
    id,
    workspaceId,
    folderId: (d.folderId as string | null) ?? null,
    name: d.name as string,
    mime: d.mime as string,
    status: d.status as string,
    currentVersionId: (d.currentVersionId as string | null) ?? null,
    createdBy: d.createdBy as string,
    createdAt: d.createdAt as number,
    updatedAt: d.updatedAt as number,
    sizeBytes: (d.sizeBytes as number) ?? 0,
    sha256: (d.sha256 as string | null) ?? null,
    simhash: (d.simhash as string | null) ?? null,
    versionCount: (d.versionCount as number) ?? 0,
    lastVersionNumber: (d.lastVersionNumber as number) ?? 0,
    metadata: (d.metadata as DocMetadata | null) ?? null,
    analysis: (d.analysis as Record<string, unknown> | null) ?? null,
  };
}

export async function getDocument(fs: Firestore, ws: string, id: string): Promise<DocRow | null> {
  const d = await fs.get(docPath(ws, id));
  return d ? toDocRow(ws, id, d) : null;
}

export interface VersionRow {
  id: string;
  documentId: string;
  workspaceId: string;
  versionNumber: number;
  storageKey: string;
  sizeBytes: number;
  mime: string;
  sha256: string;
  createdBy: string;
  createdAt: number;
  pagesStored: number;
  charsStored: number;
}

export function toVersion(ws: string, documentId: string, id: string, d: Doc): VersionRow {
  return {
    id,
    documentId,
    workspaceId: ws,
    versionNumber: d.versionNumber as number,
    storageKey: d.storageKey as string,
    sizeBytes: d.sizeBytes as number,
    mime: d.mime as string,
    sha256: d.sha256 as string,
    createdBy: d.createdBy as string,
    createdAt: d.createdAt as number,
    pagesStored: (d.pagesStored as number) ?? 0,
    charsStored: (d.charsStored as number) ?? 0,
  };
}

export async function getVersion(
  fs: Firestore,
  ws: string,
  documentId: string,
  vid: string,
): Promise<VersionRow | null> {
  const d = await fs.get(versionPath(ws, documentId, vid));
  return d ? toVersion(ws, documentId, vid, d) : null;
}

export async function listVersions(fs: Firestore, ws: string, documentId: string) {
  const rows = await fs.query(versionsPath(ws, documentId), {
    orderBy: [{ field: 'versionNumber', dir: 'desc' }],
    limit: 50,
  });
  return rows.map((r) => toVersion(ws, documentId, r.id, r.data));
}

/** Incremento dos contadores do workspace (valores negativos descontam). */
export function wsCounters(
  ws: string,
  by: { storageBytesUsed?: number; documentCount?: number; textCharsUsed?: number },
): Write[] {
  return Object.entries(by)
    .filter(([, n]) => n)
    .map(([field, n]) => ({
      op: 'increment' as const,
      path: `workspaces/${ws}`,
      field,
      by: n as number,
    }));
}

/** Soma ao uso (em bytes) do membro que enviou a versão. */
export function memberBytes(ws: string, userId: string, by: number): Write[] {
  return by
    ? [{ op: 'increment', path: `workspaces/${ws}/members/${userId}`, field: 'bytesUploaded', by }]
    : [];
}

export function usageIncrement(ws: string, metric: string, by = 1): Write {
  return { op: 'increment', path: usagePath(ws, metric, monthPeriod()), field: 'amount', by };
}

export async function usageAmount(fs: Firestore, ws: string, metric: string): Promise<number> {
  const d = await fs.get(usagePath(ws, metric, monthPeriod()));
  return (d?.amount as number | undefined) ?? 0;
}

/** Todos os documentos do workspace (até o limite do plano; usado em listagens e comparações). */
export async function listDocuments(fs: Firestore, ws: string, limit = 1000): Promise<DocRow[]> {
  const rows = await fs.query(docsPath(ws), { limit });
  return rows.map((r) => toDocRow(ws, r.id, r.data));
}

/** Apaga, em lotes de 500, todos os documentos de uma consulta. */
export async function deleteWhere(
  fs: Firestore,
  collection: string,
  where: NonNullable<Parameters<Firestore['query']>[1]>['where'],
): Promise<number> {
  let total = 0;
  for (;;) {
    const rows = await fs.query(collection, { where, limit: 400 });
    if (rows.length === 0) return total;
    await fs.commit(rows.map((r) => ({ op: 'delete' as const, path: r.path })));
    total += rows.length;
    if (rows.length < 400) return total;
  }
}
