import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  folderCreateSchema,
  folderUpdateSchema,
  MAX_FOLDER_DEPTH,
  MAX_FOLDERS_PER_WORKSPACE,
} from '@docupilot/shared';
import { assertFolderAccess, getFolderAccess } from '../access';
import { documents } from '../db/schema';
import { AppError, notFound } from '../errors';
import { requireFirestore } from '../firestoreDeps';
import { parseBody } from '../http';
import { requireAuth } from '../middleware/auth';
import { requireWorkspacePermission } from '../middleware/workspace';
import { auditWrite } from '../store/identity';
import { folderPath, listFolders, type FolderRow } from '../store/folders';
import type { AppVariables } from '../types';

export const folderRoutes = new Hono<{ Variables: AppVariables }>();
folderRoutes.use('*', requireAuth);

function nameTaken(all: FolderRow[], parentId: string | null, name: string, exceptId?: string) {
  const lower = name.toLocaleLowerCase();
  return all.some(
    (f) => f.id !== exceptId && f.parentId === parentId && f.name.toLocaleLowerCase() === lower,
  );
}

/** Ids da subárvore (inclui a própria pasta) e a altura relativa (1 = só a pasta). */
function subtree(all: FolderRow[], rootId: string): { ids: string[]; height: number } {
  const children = new Map<string, FolderRow[]>();
  for (const f of all) {
    if (f.parentId) children.set(f.parentId, [...(children.get(f.parentId) ?? []), f]);
  }
  const ids: string[] = [];
  let height = 1;
  const walk = (id: string, level: number) => {
    ids.push(id);
    height = Math.max(height, level);
    for (const child of children.get(id) ?? []) walk(child.id, level + 1);
  };
  walk(rootId, 1);
  return { ids, height };
}

folderRoutes.get('/:workspaceId/folders', requireWorkspacePermission('read'), async (c) => {
  const access = await getFolderAccess(c);
  const rows = await listFolders(requireFirestore(c.get('deps')), c.get('member').workspaceId);
  const hidden = new Set(access.hiddenIds);
  return c.json({
    folders: rows
      .filter((f) => !hidden.has(f.id))
      .map((f) => ({ ...f, access: access.level(f.id) })),
  });
});

folderRoutes.post('/:workspaceId/folders', requireWorkspacePermission('edit'), async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { workspaceId } = c.get('member');
  const input = await parseBody(c, folderCreateSchema);
  const parentId = input.parentId ?? null;
  const all = await listFolders(fs, workspaceId);
  if (all.length >= MAX_FOLDERS_PER_WORKSPACE) {
    throw new AppError('QUOTA_EXCEEDED', 429, 'Limite de pastas do workspace atingido.');
  }
  let depth = 1;
  if (parentId) {
    const parent = all.find((f) => f.id === parentId);
    if (!parent) throw notFound();
    await assertFolderAccess(c, parentId, 'edit');
    depth = parent.depth + 1;
  }
  if (depth > MAX_FOLDER_DEPTH) {
    throw new AppError(
      'VALIDATION_ERROR',
      400,
      `Profundidade máxima de ${MAX_FOLDER_DEPTH} níveis.`,
    );
  }
  if (nameTaken(all, parentId, input.name)) {
    throw new AppError('CONFLICT', 409, 'Já existe uma pasta com esse nome neste local.');
  }
  const user = c.get('user');
  const folderId = crypto.randomUUID();
  const now = Date.now();
  await fs.commit([
    {
      op: 'create',
      path: folderPath(workspaceId, folderId),
      data: {
        parentId,
        name: input.name,
        depth,
        restricted: false,
        createdBy: user.id,
        createdAt: now,
        updatedAt: now,
      },
    },
    auditWrite(
      {
        userId: user.id,
        workspaceId,
        action: 'folder.created',
        targetType: 'folder',
        targetId: folderId,
      },
      now,
    ),
  ]);
  return c.json({ folder: { id: folderId, parentId, name: input.name, depth } }, 201);
});

folderRoutes.patch(
  '/:workspaceId/folders/:folderId',
  requireWorkspacePermission('edit'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    const input = await parseBody(c, folderUpdateSchema);
    const all = await listFolders(fs, workspaceId);
    const folder = all.find((f) => f.id === c.req.param('folderId'));
    if (!folder) throw notFound();
    await assertFolderAccess(c, folder.id, 'edit');

    const newName = input.name ?? folder.name;
    const newParent = input.parentId === undefined ? folder.parentId : input.parentId;
    const { ids, height } = subtree(all, folder.id);

    let newDepth = 1;
    if (newParent) {
      const parent = all.find((f) => f.id === newParent);
      if (!parent) throw notFound();
      await assertFolderAccess(c, parent.id, 'edit');
      if (ids.includes(parent.id)) {
        throw new AppError(
          'VALIDATION_ERROR',
          400,
          'Uma pasta não pode ser movida para dentro de si.',
        );
      }
      newDepth = parent.depth + 1;
    }
    if (newDepth + height - 1 > MAX_FOLDER_DEPTH) {
      throw new AppError(
        'VALIDATION_ERROR',
        400,
        `Profundidade máxima de ${MAX_FOLDER_DEPTH} níveis.`,
      );
    }
    if (nameTaken(all, newParent, newName, folder.id)) {
      throw new AppError('CONFLICT', 409, 'Já existe uma pasta com esse nome neste local.');
    }

    const delta = newDepth - folder.depth;
    const now = Date.now();
    const byId = new Map(all.map((f) => [f.id, f]));
    // Pasta + subárvore + auditoria num lote só (a profundidade nunca fica pela metade).
    await fs.commit([
      {
        op: 'update',
        path: folderPath(workspaceId, folder.id),
        data: { name: newName, parentId: newParent, depth: newDepth, updatedAt: now },
      },
      ...(delta === 0
        ? []
        : ids
            .filter((id) => id !== folder.id)
            .map((id) => ({
              op: 'update' as const,
              path: folderPath(workspaceId, id),
              data: { depth: byId.get(id)!.depth + delta },
            }))),
      auditWrite(
        {
          userId: user.id,
          workspaceId,
          action: 'folder.updated',
          targetType: 'folder',
          targetId: folder.id,
        },
        now,
      ),
    ]);
    return c.json({
      folder: { id: folder.id, parentId: newParent, name: newName, depth: newDepth },
    });
  },
);

folderRoutes.delete(
  '/:workspaceId/folders/:folderId',
  requireWorkspacePermission('delete'),
  async (c) => {
    const { db } = c.get('deps');
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    const folderId = c.req.param('folderId');
    if (!(await fs.get(folderPath(workspaceId, folderId)))) throw notFound();
    await assertFolderAccess(c, folderId, 'delete');
    const child = await fs.query(`workspaces/${workspaceId}/folders`, {
      where: [{ field: 'parentId', op: '==', value: folderId }],
      limit: 1,
    });
    // TRANSITÓRIO: documentos ainda no Postgres até a fatia de documentos migrar.
    const doc = await db
      .select({ id: documents.id })
      .from(documents)
      .where(and(eq(documents.workspaceId, workspaceId), eq(documents.folderId, folderId)))
      .limit(1);
    if (child.length > 0 || doc.length > 0) {
      throw new AppError('CONFLICT', 409, 'A pasta não está vazia.');
    }
    await fs.commit([
      { op: 'delete', path: folderPath(workspaceId, folderId) },
      auditWrite({
        userId: user.id,
        workspaceId,
        action: 'folder.deleted',
        targetType: 'folder',
        targetId: folderId,
      }),
    ]);
    return c.json({ ok: true });
  },
);
