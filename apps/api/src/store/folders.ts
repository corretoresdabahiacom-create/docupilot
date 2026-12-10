/**
 * Pastas no Firestore.
 *  - workspaces/{ws}/folders/{id}        → { parentId, name, depth, restricted, createdBy, createdAt, updatedAt }
 *  - workspaces/{ws}/folderGrants/{folderId}__{uid} → { folderId, userId, access, grantedBy, createdAt }
 * As concessões ficam numa coleção plana do workspace para achar "todas as do usuário" com uma
 * consulta de igualdade (índice simples automático).
 */
import { MAX_FOLDERS_PER_WORKSPACE } from '@docupilot/shared';
import type { Doc, Firestore } from '../firestore/client';

export interface FolderRow {
  id: string;
  parentId: string | null;
  name: string;
  depth: number;
  restricted: boolean;
}

export const foldersPath = (ws: string) => `workspaces/${ws}/folders`;
export const folderPath = (ws: string, id: string) => `${foldersPath(ws)}/${id}`;
export const grantsPath = (ws: string) => `workspaces/${ws}/folderGrants`;
export const grantPath = (ws: string, folderId: string, userId: string) =>
  `${grantsPath(ws)}/${folderId}__${userId}`;

export function toFolder(id: string, d: Doc): FolderRow {
  return {
    id,
    parentId: (d.parentId as string | null) ?? null,
    name: d.name as string,
    depth: d.depth as number,
    restricted: d.restricted === true,
  };
}

/** Todas as pastas do workspace, por nome (no máximo o limite do plano + 1). */
export async function listFolders(fs: Firestore, ws: string): Promise<FolderRow[]> {
  const rows = await fs.query(foldersPath(ws), {
    orderBy: [{ field: 'name' }],
    limit: MAX_FOLDERS_PER_WORKSPACE + 1,
  });
  return rows.map((r) => toFolder(r.id, r.data));
}

export async function getFolder(fs: Firestore, ws: string, id: string): Promise<FolderRow | null> {
  const d = await fs.get(folderPath(ws, id));
  return d ? toFolder(id, d) : null;
}

export async function grantsOfUser(fs: Firestore, ws: string, userId: string) {
  const rows = await fs.query(grantsPath(ws), {
    where: [{ field: 'userId', op: '==', value: userId }],
  });
  return rows.map((r) => ({
    folderId: r.data.folderId as string,
    access: r.data.access as string,
  }));
}

export async function grantsOfFolder(fs: Firestore, ws: string, folderId: string) {
  const rows = await fs.query(grantsPath(ws), {
    where: [{ field: 'folderId', op: '==', value: folderId }],
  });
  return rows.map((r) => ({ userId: r.data.userId as string, access: r.data.access as string }));
}
