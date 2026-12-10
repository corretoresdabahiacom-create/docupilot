import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  canAssignRole,
  canManageMember,
  folderGrantSchema,
  folderRestrictSchema,
  inviteAcceptSchema,
  inviteCreateSchema,
  isRole,
  memberUpdateSchema,
  organizationCreateSchema,
  workspaceCreateSchema,
} from '@docupilot/shared';
import { randomToken, sha256Hex } from '../auth/crypto';
import { runBatch } from '../db/batch';
import { documentVersions, folderMembers, folders } from '../db/schema';
import { AppError, forbidden, notFound } from '../errors';
import type { Write } from '../firestore/client';
import { requireFirestore } from '../firestoreDeps';
import { parseBody } from '../http';
import { requireAuth } from '../middleware/auth';
import { requireWorkspacePermission } from '../middleware/workspace';
import { loadQuotas } from '../quotas';
import {
  auditWrite,
  getMemberRole,
  getUsers,
  inviteTokenPath,
  invitePath,
  membershipPath,
  newWorkspaceWrites,
  orgMemberPath,
  orgMembershipPath,
  wsMemberPath,
} from '../store/identity';
import type { AppVariables } from '../types';

export const teamRoutes = new Hono<{ Variables: AppVariables }>();

const HOUR_MS = 3_600_000;

// ---------- empresas (organizations) ----------

teamRoutes.post('/organizations', requireAuth, async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const user = c.get('user');
  const input = await parseBody(c, organizationCreateSchema);
  const orgId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  const workspaceName = input.workspaceName ?? 'Geral';
  const now = Date.now();
  await fs.commit([
    {
      op: 'create',
      path: `organizations/${orgId}`,
      data: { name: input.name, kind: 'company', ownerUserId: user.id, createdAt: now },
    },
    { op: 'create', path: orgMemberPath(orgId, user.id), data: { role: 'owner', createdAt: now } },
    {
      op: 'create',
      path: orgMembershipPath(user.id, orgId),
      data: { role: 'owner', name: input.name, kind: 'company', createdAt: now },
    },
    ...newWorkspaceWrites({ workspaceId, orgId, name: workspaceName, ownerId: user.id, now }),
    auditWrite(
      {
        userId: user.id,
        workspaceId,
        action: 'organization.created',
        targetType: 'organization',
        targetId: orgId,
      },
      now,
    ),
  ]);
  return c.json(
    {
      organization: { id: orgId, name: input.name, kind: 'company' },
      workspace: { id: workspaceId, name: workspaceName, isPersonal: false, role: 'owner' },
    },
    201,
  );
});

teamRoutes.get('/organizations', requireAuth, async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const rows = await fs.query(`users/${c.get('user').id}/orgMemberships`);
  const organizations = rows
    .map((r) => ({
      id: r.id,
      name: r.data.name as string,
      kind: r.data.kind as string,
      role: r.data.role as string,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return c.json({ organizations });
});

/** Novo workspace dentro de uma empresa: só owner/admin da empresa. */
teamRoutes.post('/organizations/:orgId/workspaces', requireAuth, async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const user = c.get('user');
  const orgId = c.req.param('orgId');
  const [member, org] = await Promise.all([
    fs.get(orgMemberPath(orgId, user.id)),
    fs.get(`organizations/${orgId}`),
  ]);
  if (!member || !org) throw notFound();
  if (org.kind !== 'company' || (member.role !== 'owner' && member.role !== 'admin')) {
    throw forbidden();
  }
  const input = await parseBody(c, workspaceCreateSchema);
  const workspaceId = crypto.randomUUID();
  const now = Date.now();
  await fs.commit([
    // Quem cria é owner do novo workspace.
    ...newWorkspaceWrites({ workspaceId, orgId, name: input.name, ownerId: user.id, now }),
    auditWrite(
      {
        userId: user.id,
        workspaceId,
        action: 'workspace.created',
        targetType: 'workspace',
        targetId: workspaceId,
      },
      now,
    ),
  ]);
  return c.json(
    { workspace: { id: workspaceId, name: input.name, isPersonal: false, role: 'owner' } },
    201,
  );
});

// ---------- membros ----------

/** TRANSITÓRIO: o uso por membro ainda vem dos documentos, que seguem no Postgres. */
async function memberUsage(db: AppVariables['deps']['db'], workspaceId: string) {
  const rows = await db
    .select({
      userId: documentVersions.createdBy,
      total: sql<number>`coalesce(sum(${documentVersions.sizeBytes}), 0)`,
    })
    .from(documentVersions)
    .where(eq(documentVersions.workspaceId, workspaceId))
    .groupBy(documentVersions.createdBy);
  return new Map(rows.map((r) => [r.userId, Number(r.total)]));
}

teamRoutes.get(
  '/workspaces/:workspaceId/members',
  requireAuth,
  requireWorkspacePermission('read'),
  async (c) => {
    const { db } = c.get('deps');
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId, role } = c.get('member');
    const me = c.get('user');
    const quotas = await loadQuotas(db);
    const manager = role === 'owner' || role === 'admin';
    const rows = await fs.query(`workspaces/${workspaceId}/members`, {
      orderBy: [{ field: 'createdAt' }],
    });
    const users = await getUsers(
      fs,
      rows.map((r) => r.id),
    );
    const usage = await memberUsage(db, workspaceId);
    return c.json({
      members: rows.map((m) => {
        const u = users.get(m.id);
        const quotaBytes = (m.data.quotaBytes as number | null) ?? null;
        return {
          userId: m.id,
          role: m.data.role,
          displayName: u?.displayName ?? '',
          joinedAt: m.data.createdAt,
          isMe: m.id === me.id,
          // E-mail e cota só para quem gerencia membros; cada um vê o próprio uso.
          ...(manager ? { email: u?.email } : {}),
          ...(manager || m.id === me.id
            ? {
                usedBytes: usage.get(m.id) ?? 0,
                quotaBytes: quotaBytes ?? quotas.storageBytesPerMember,
                quotaIsDefault: quotaBytes === null,
              }
            : {}),
        };
      }),
      maxMembers: quotas.membersPerWorkspace,
    });
  },
);

async function targetMember(c: Parameters<typeof requireAuth>[0], userId: string) {
  const { workspaceId } = c.get('member');
  const role = await getMemberRole(requireFirestore(c.get('deps')), workspaceId, userId);
  if (!role || !isRole(role)) throw notFound();
  return role;
}

teamRoutes.patch(
  '/workspaces/:workspaceId/members/:userId',
  requireAuth,
  requireWorkspacePermission('manage_members'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId, role: actorRole } = c.get('member');
    const me = c.get('user');
    const userId = c.req.param('userId');
    const input = await parseBody(c, memberUpdateSchema);
    const current = await targetMember(c, userId);
    if (userId === me.id && input.role !== undefined) {
      throw new AppError('FORBIDDEN', 403, 'Você não pode alterar o próprio papel.');
    }
    if (!canManageMember(actorRole, current)) throw forbidden();
    if (input.role !== undefined && !canAssignRole(actorRole, input.role)) throw forbidden();
    const writes: Write[] = [];
    const set: Record<string, string | number | null> = {};
    if (input.role !== undefined) set.role = input.role;
    if (input.quotaBytes !== undefined) set.quotaBytes = input.quotaBytes;
    if (Object.keys(set).length > 0) {
      writes.push({ op: 'update', path: wsMemberPath(workspaceId, userId), data: set });
    }
    // A cópia usada na listagem de workspaces do usuário acompanha o papel.
    if (input.role !== undefined) {
      writes.push({
        op: 'update',
        path: membershipPath(userId, workspaceId),
        data: { role: input.role },
      });
    }
    writes.push(
      auditWrite({
        userId: me.id,
        workspaceId,
        action: 'member.updated',
        targetType: 'user',
        targetId: userId,
        meta: {
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.quotaBytes !== undefined ? { quotaChanged: true } : {}),
        },
      }),
    );
    await fs.commit(writes);
    return c.json({ ok: true });
  },
);

/** Remover membro (gestor acima dele) ou sair do workspace (o próprio membro, exceto o owner). */
teamRoutes.delete(
  '/workspaces/:workspaceId/members/:userId',
  requireAuth,
  async (c, next) => {
    // Sair não exige `manage_members`: só ser membro.
    if (c.req.param('userId') === c.get('user').id) {
      return requireWorkspacePermission('read')(c, next);
    }
    return requireWorkspacePermission('manage_members')(c, next);
  },
  async (c) => {
    const { db } = c.get('deps');
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId, role: actorRole } = c.get('member');
    const me = c.get('user');
    const userId = c.req.param('userId');
    const current = await targetMember(c, userId);
    if (userId === me.id) {
      if (current === 'owner') {
        throw new AppError('CONFLICT', 409, 'O proprietário não pode sair do workspace.');
      }
    } else if (!canManageMember(actorRole, current)) {
      throw forbidden();
    }
    await fs.commit([
      { op: 'delete', path: wsMemberPath(workspaceId, userId) },
      { op: 'delete', path: membershipPath(userId, workspaceId) },
      auditWrite({
        userId: me.id,
        workspaceId,
        action: userId === me.id ? 'member.left' : 'member.removed',
        targetType: 'user',
        targetId: userId,
      }),
    ]);
    // TRANSITÓRIO: as concessões de pasta ainda estão no Postgres (somem na fatia de pastas).
    await runBatch(db, [
      db
        .delete(folderMembers)
        .where(
          and(
            eq(folderMembers.userId, userId),
            sql`${folderMembers.folderId} IN (SELECT id FROM folders WHERE workspace_id = ${workspaceId})`,
          ),
        ),
    ]);
    return c.json({ ok: true });
  },
);

// ---------- convites por link ----------

async function assertCompanyWorkspace(c: Parameters<typeof requireAuth>[0]) {
  const { workspaceId } = c.get('member');
  const ws = await requireFirestore(c.get('deps')).get(`workspaces/${workspaceId}`);
  if (!ws) throw notFound();
  if (ws.isPersonal) {
    throw new AppError('CONFLICT', 409, 'Workspace pessoal não aceita convites.');
  }
  return { organizationId: ws.organizationId as string, name: ws.name as string };
}

teamRoutes.post(
  '/workspaces/:workspaceId/invites',
  requireAuth,
  requireWorkspacePermission('manage_members'),
  async (c) => {
    const { db } = c.get('deps');
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId, role: actorRole } = c.get('member');
    const me = c.get('user');
    const input = await parseBody(c, inviteCreateSchema);
    if (!canAssignRole(actorRole, input.role)) throw forbidden();
    const ws = await assertCompanyWorkspace(c);
    const quotas = await loadQuotas(db);
    const now = Date.now();
    const open = await fs.query(`workspaces/${workspaceId}/invites`, {
      where: [{ field: 'expiresAt', op: '>', value: now }],
    });
    const pending = open.filter((r) => r.data.usedAt === null).length;
    if (pending >= quotas.invitesPendingPerWorkspace) {
      throw new AppError('QUOTA_EXCEEDED', 429, 'Há convites pendentes demais neste workspace.');
    }
    const token = randomToken(32);
    const inviteId = crypto.randomUUID();
    const expiresAt = now + input.expiresInHours * HOUR_MS;
    await fs.commit([
      {
        op: 'create',
        path: invitePath(workspaceId, inviteId),
        data: {
          organizationId: ws.organizationId,
          role: input.role,
          createdBy: me.id,
          expiresAt,
          usedAt: null,
          createdAt: now,
        },
      },
      // Índice de busca pelo hash: o token em claro nunca é gravado.
      {
        op: 'create',
        path: inviteTokenPath(await sha256Hex(token)),
        data: { workspaceId, inviteId },
      },
      auditWrite(
        {
          userId: me.id,
          workspaceId,
          action: 'invite.created',
          targetType: 'invite',
          targetId: inviteId,
          meta: { role: input.role },
        },
        now,
      ),
    ]);
    // O token só aparece AQUI; no banco fica apenas o hash. Sem e-mail transacional: o link é
    // entregue pelo próprio usuário (copiar e enviar).
    return c.json(
      { invite: { id: inviteId, role: input.role, expiresAt, token, path: `/convite/${token}` } },
      201,
    );
  },
);

teamRoutes.get(
  '/workspaces/:workspaceId/invites',
  requireAuth,
  requireWorkspacePermission('manage_members'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const rows = await fs.query(`workspaces/${workspaceId}/invites`, {
      orderBy: [{ field: 'createdAt', dir: 'desc' }],
      limit: 50,
    });
    const now = Date.now();
    return c.json({
      invites: rows.map((r) => {
        const usedAt = (r.data.usedAt as number | null) ?? null;
        const expiresAt = r.data.expiresAt as number;
        return {
          id: r.id,
          role: r.data.role,
          expiresAt,
          usedAt,
          createdAt: r.data.createdAt,
          status: usedAt ? 'used' : expiresAt <= now ? 'expired' : 'pending',
        };
      }),
    });
  },
);

teamRoutes.delete(
  '/workspaces/:workspaceId/invites/:inviteId',
  requireAuth,
  requireWorkspacePermission('manage_members'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const inviteId = c.req.param('inviteId');
    const found = await fs.get(invitePath(workspaceId, inviteId));
    if (!found) throw notFound();
    const writes: Write[] = [{ op: 'delete', path: invitePath(workspaceId, inviteId) }];
    const tokenDocs = await fs.query('inviteTokens', {
      where: [{ field: 'inviteId', op: '==', value: inviteId }],
    });
    for (const t of tokenDocs) writes.push({ op: 'delete', path: `inviteTokens/${t.id}` });
    writes.push(
      auditWrite({
        userId: c.get('user').id,
        workspaceId,
        action: 'invite.revoked',
        targetType: 'invite',
        targetId: inviteId,
      }),
    );
    await fs.commit(writes);
    return c.json({ ok: true });
  },
);

async function findValidInvite(fs: ReturnType<typeof requireFirestore>, token: string) {
  const ref = await fs.get(inviteTokenPath(await sha256Hex(token)));
  if (!ref) return null;
  const workspaceId = ref.workspaceId as string;
  const inviteId = ref.inviteId as string;
  const [invite, ws] = await Promise.all([
    fs.get(invitePath(workspaceId, inviteId)),
    fs.get(`workspaces/${workspaceId}`),
  ]);
  if (!invite || !ws) return null;
  const org = await fs.get(`organizations/${invite.organizationId as string}`);
  // Token desconhecido, usado, expirado ou de workspace pessoal: a mesma resposta (404).
  if (!org || invite.usedAt !== null || (invite.expiresAt as number) <= Date.now()) return null;
  if (ws.isPersonal === true || !isRole(invite.role)) return null;
  return {
    id: inviteId,
    organizationId: invite.organizationId as string,
    workspaceId,
    role: invite.role,
    expiresAt: invite.expiresAt as number,
    workspaceName: ws.name as string,
    organizationName: org.name as string,
  };
}

/** Prévia do convite para quem recebeu o link (antes de entrar). Só dados mínimos. */
teamRoutes.get('/invites/:token', async (c) => {
  const invite = await findValidInvite(requireFirestore(c.get('deps')), c.req.param('token'));
  if (!invite) throw notFound();
  return c.json({
    invite: {
      organizationName: invite.organizationName,
      workspaceName: invite.workspaceName,
      role: invite.role,
      expiresAt: invite.expiresAt,
    },
  });
});

teamRoutes.post('/invites/accept', requireAuth, async (c) => {
  const { db } = c.get('deps');
  const fs = requireFirestore(c.get('deps'));
  const me = c.get('user');
  const input = await parseBody(c, inviteAcceptSchema);
  const found = await findValidInvite(fs, input.token);
  if (!found) throw notFound();
  const { workspaceId } = found;
  const quotas = await loadQuotas(db);

  // Transação: só um aceite vence a corrida pelo mesmo link (uso único) e o limite de membros
  // é conferido junto com a gravação.
  await fs.transaction(async (tx) => {
    const invite = await tx.get(invitePath(workspaceId, found.id));
    if (!invite || invite.usedAt !== null || (invite.expiresAt as number) <= Date.now()) {
      throw notFound();
    }
    if (await tx.get(wsMemberPath(workspaceId, me.id))) {
      throw new AppError('CONFLICT', 409, 'Você já é membro deste workspace.');
    }
    const members = await tx.query(`workspaces/${workspaceId}/members`);
    if (members.length >= quotas.membersPerWorkspace) {
      throw new AppError('QUOTA_EXCEEDED', 429, 'O workspace atingiu o limite de membros.');
    }
    const now = Date.now();
    tx.write({ op: 'update', path: invitePath(workspaceId, found.id), data: { usedAt: now } });
    tx.write({
      op: 'create',
      path: wsMemberPath(workspaceId, me.id),
      data: { role: found.role, quotaBytes: null, createdAt: now },
    });
    tx.write({
      op: 'create',
      path: membershipPath(me.id, workspaceId),
      data: { role: found.role, name: found.workspaceName, isPersonal: false, createdAt: now },
    });
    // Entrar no workspace também vincula à empresa (sem sobrescrever vínculo que já exista).
    if (!(await tx.get(orgMemberPath(found.organizationId, me.id)))) {
      tx.write({
        op: 'create',
        path: orgMemberPath(found.organizationId, me.id),
        data: { role: found.role, createdAt: now },
      });
      tx.write({
        op: 'create',
        path: orgMembershipPath(me.id, found.organizationId),
        data: { role: found.role, name: found.organizationName, kind: 'company', createdAt: now },
      });
    }
    tx.write(
      auditWrite(
        {
          userId: me.id,
          workspaceId,
          action: 'invite.accepted',
          targetType: 'invite',
          targetId: found.id,
          meta: { role: found.role },
        },
        now,
      ),
    );
  });
  return c.json({
    workspace: { id: workspaceId, name: found.workspaceName, role: found.role },
  });
});

// ---------- histórico por workspace ----------

teamRoutes.get(
  '/workspaces/:workspaceId/activity',
  requireAuth,
  requireWorkspacePermission('share'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const before = Number(c.req.query('before'));
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 100);
    const rows = await fs.query('auditLogs', {
      where: [
        { field: 'workspaceId', op: '==', value: workspaceId },
        ...(Number.isFinite(before) && before > 0
          ? [{ field: 'createdAt', op: '<' as const, value: before }]
          : []),
      ],
      orderBy: [{ field: 'createdAt', dir: 'desc' }],
      limit: limit + 1,
    });
    const page = rows.slice(0, limit);
    const users = await getUsers(
      fs,
      page.map((r) => r.data.userId as string | null).filter((u): u is string => !!u),
    );
    return c.json({
      events: page.map((r) => ({
        id: r.id,
        action: r.data.action,
        targetType: r.data.targetType,
        targetId: r.data.targetId,
        // Só metadados: nunca conteúdo de documento (decisão do briefing).
        meta: r.data.meta ? safeJson(r.data.meta as string) : null,
        createdAt: r.data.createdAt,
        userId: r.data.userId,
        displayName: users.get(r.data.userId as string)?.displayName ?? null,
      })),
      next:
        rows.length > limit ? ((page[page.length - 1]?.data.createdAt as number) ?? null) : null,
    });
  },
);

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

// ---------- pastas compartilhadas (restritas + concessões por membro) ----------
// TRANSITÓRIO: pastas e concessões seguem no Postgres até a fatia de pastas; membros e auditoria já
// vêm do Firestore.

async function loadFolder(c: Parameters<typeof requireAuth>[0], folderId: string) {
  const { db } = c.get('deps');
  const { workspaceId } = c.get('member');
  const f = (
    await db
      .select({ id: folders.id, restricted: folders.restricted })
      .from(folders)
      .where(and(eq(folders.id, folderId), eq(folders.workspaceId, workspaceId)))
      .limit(1)
  )[0];
  if (!f) throw notFound();
  return f;
}

teamRoutes.get(
  '/workspaces/:workspaceId/folders/:folderId/access',
  requireAuth,
  requireWorkspacePermission('share'),
  async (c) => {
    const { db } = c.get('deps');
    const folder = await loadFolder(c, c.req.param('folderId'));
    const rows = await db
      .select({ userId: folderMembers.userId, access: folderMembers.access })
      .from(folderMembers)
      .where(eq(folderMembers.folderId, folder.id));
    const users = await getUsers(
      requireFirestore(c.get('deps')),
      rows.map((r) => r.userId),
    );
    const grants = rows
      .filter((r) => users.has(r.userId))
      .map((r) => ({ ...r, displayName: users.get(r.userId)!.displayName }));
    return c.json({ restricted: folder.restricted, grants });
  },
);

teamRoutes.put(
  '/workspaces/:workspaceId/folders/:folderId/access',
  requireAuth,
  requireWorkspacePermission('share'),
  async (c) => {
    const { db } = c.get('deps');
    const { workspaceId } = c.get('member');
    const input = await parseBody(c, folderRestrictSchema);
    const folder = await loadFolder(c, c.req.param('folderId'));
    await runBatch(db, [
      db
        .update(folders)
        .set({ restricted: input.restricted, updatedAt: Date.now() })
        .where(eq(folders.id, folder.id)),
    ]);
    await requireFirestore(c.get('deps')).commit([
      auditWrite({
        userId: c.get('user').id,
        workspaceId,
        action: input.restricted ? 'folder.restricted' : 'folder.unrestricted',
        targetType: 'folder',
        targetId: folder.id,
      }),
    ]);
    return c.json({ restricted: input.restricted });
  },
);

teamRoutes.put(
  '/workspaces/:workspaceId/folders/:folderId/access/:userId',
  requireAuth,
  requireWorkspacePermission('share'),
  async (c) => {
    const { db } = c.get('deps');
    const { workspaceId } = c.get('member');
    const userId = c.req.param('userId');
    const input = await parseBody(c, folderGrantSchema);
    const folder = await loadFolder(c, c.req.param('folderId'));
    // A concessão só vale para quem é membro DESTE workspace.
    await targetMember(c, userId);
    await runBatch(db, [
      db
        .insert(folderMembers)
        .values({ folderId: folder.id, userId, access: input.access, grantedBy: c.get('user').id })
        .onConflictDoUpdate({
          target: [folderMembers.folderId, folderMembers.userId],
          set: { access: input.access, grantedBy: c.get('user').id },
        }),
    ]);
    await requireFirestore(c.get('deps')).commit([
      auditWrite({
        userId: c.get('user').id,
        workspaceId,
        action: 'folder.access_granted',
        targetType: 'folder',
        targetId: folder.id,
        meta: { access: input.access },
      }),
    ]);
    return c.json({ ok: true });
  },
);

teamRoutes.delete(
  '/workspaces/:workspaceId/folders/:folderId/access/:userId',
  requireAuth,
  requireWorkspacePermission('share'),
  async (c) => {
    const { db } = c.get('deps');
    const { workspaceId } = c.get('member');
    const folder = await loadFolder(c, c.req.param('folderId'));
    await runBatch(db, [
      db
        .delete(folderMembers)
        .where(
          and(
            eq(folderMembers.folderId, folder.id),
            eq(folderMembers.userId, c.req.param('userId')),
          ),
        ),
    ]);
    await requireFirestore(c.get('deps')).commit([
      auditWrite({
        userId: c.get('user').id,
        workspaceId,
        action: 'folder.access_revoked',
        targetType: 'folder',
        targetId: folder.id,
      }),
    ]);
    return c.json({ ok: true });
  },
);
