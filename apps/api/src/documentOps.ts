import type { Firestore, Write } from './firestore/client';
import { auditWrite } from './store/identity';
import {
  deleteWhere,
  docPath,
  fieldsPath,
  findingsPath,
  hashesPath,
  listVersions,
  memberBytes,
  pagesPath,
  versionPath,
  wsCounters,
} from './store/documents';
import type { StorageProvider } from './storage/types';

/**
 * Exclusão completa de um documento (banco e objetos), usada pela rota do usuário e pela
 * moderação. Primeiro um lote atômico tira o documento, as versões, os hashes e ajusta os
 * contadores; só depois o texto das páginas e os campos extraídos (volume maior, em lotes) e os
 * objetos. Falha na limpeza deixa lixo invisível (custo), nunca documentos sem arquivo.
 */
export async function deleteDocumentCascade(
  fs: Firestore,
  storage: StorageProvider | null,
  doc: { id: string; workspaceId: string },
  audit: { userId: string; action: string; meta?: Record<string, string | number | boolean> },
): Promise<{ storageCleaned: boolean }> {
  const ws = doc.workspaceId;
  const versions = await listVersions(fs, ws, doc.id);
  const bytes = versions.reduce((n, v) => n + v.sizeBytes, 0);
  const chars = versions.reduce((n, v) => n + v.charsStored, 0);
  const perMember = new Map<string, number>();
  for (const v of versions)
    perMember.set(v.createdBy, (perMember.get(v.createdBy) ?? 0) + v.sizeBytes);

  const writes: Write[] = [
    ...versions.flatMap((v): Write[] => [
      { op: 'delete', path: versionPath(ws, doc.id, v.id) },
      { op: 'delete', path: `${hashesPath(ws)}/${v.id}` },
    ]),
    { op: 'delete', path: docPath(ws, doc.id) },
    ...wsCounters(ws, { storageBytesUsed: -bytes, documentCount: -1, textCharsUsed: -chars }),
    ...[...perMember].flatMap(([uid, n]) => memberBytes(ws, uid, -n)),
    auditWrite({
      userId: audit.userId,
      workspaceId: ws,
      action: audit.action,
      targetType: 'document',
      targetId: doc.id,
      meta: { versions: versions.length, bytes, ...audit.meta },
    }),
  ];
  await fs.commit(writes);

  for (const v of versions) {
    await deleteWhere(fs, pagesPath(ws), [{ field: 'versionId', op: '==', value: v.id }]);
  }
  await deleteWhere(fs, fieldsPath(ws, doc.id), []);
  await deleteWhere(fs, findingsPath(ws, doc.id), []);

  let storageCleaned = true;
  if (storage && versions.length > 0) {
    try {
      await storage.deleteMany(versions.map((v) => v.storageKey));
    } catch {
      storageCleaned = false;
      console.error('storage cleanup failed');
    }
  }
  return { storageCleaned };
}
