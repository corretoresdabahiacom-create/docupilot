/**
 * Fatia "identidade" no Firestore: usuários, sessões, empresas/workspaces, membros, limite de
 * tentativas e auditoria. Cada função faz o mínimo de leituras (plano gratuito: 50 mil leituras/dia).
 *
 * Coleções (ids em negrito no comentário):
 *  - emails/{sha256(email)}              → { userId }               unicidade do e-mail (create falha se já existe)
 *  - users/{userId}                      → usuário + perfil juntos (1 leitura em vez de 3 joins)
 *  - users/{userId}/memberships/{wsId}   → cópia { role, name, isPersonal } para listar workspaces do usuário
 *  - sessions/{sha256(token)}            → { id, userId, … }       login = 1 leitura da sessão + 1 do usuário
 *  - organizations/{id}, organizations/{id}/members/{userId}
 *  - workspaces/{id}, workspaces/{id}/members/{userId}              papel e cota do membro
 *  - rateLimits/{sha256(chave)}, auditLogs/{id}
 */
import { sha256Hex } from '../auth/crypto';
import type { Doc, Firestore, Write } from '../firestore/client';
import type { Role } from '@docupilot/shared';

export const emailPath = async (email: string) => `emails/${await sha256Hex(email.toLowerCase())}`;
export const sessionPath = (tokenHash: string) => `sessions/${tokenHash}`;
export const userPath = (id: string) => `users/${id}`;
export const wsMemberPath = (wsId: string, userId: string) =>
  `workspaces/${wsId}/members/${userId}`;
export const membershipPath = (userId: string, wsId: string) =>
  `users/${userId}/memberships/${wsId}`;
export const rateLimitPath = async (key: string) => `rateLimits/${await sha256Hex(key)}`;

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  status: string;
  isPlatformAdmin: boolean;
  displayName: string;
  locale: string;
  theme: string;
  createdAt: number;
}

const toUser = (id: string, d: Doc): UserRecord => ({
  id,
  email: d.email as string,
  passwordHash: d.passwordHash as string,
  status: d.status as string,
  isPlatformAdmin: d.isPlatformAdmin === true,
  displayName: d.displayName as string,
  locale: (d.locale as string) ?? 'pt',
  theme: (d.theme as string) ?? 'system',
  createdAt: d.createdAt as number,
});

export async function getUser(fs: Firestore, id: string): Promise<UserRecord | null> {
  const d = await fs.get(userPath(id));
  return d ? toUser(id, d) : null;
}

export async function findUserByEmail(fs: Firestore, email: string): Promise<UserRecord | null> {
  const e = await fs.get(await emailPath(email));
  return e ? getUser(fs, e.userId as string) : null;
}

export interface AuditInput {
  userId?: string | null;
  workspaceId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  meta?: Record<string, string | number | boolean>;
}

/** Escrita de auditoria (só metadados) para entrar num lote atômico. */
export function auditWrite(entry: AuditInput, now = Date.now()): Write {
  return {
    op: 'create',
    path: `auditLogs/${crypto.randomUUID()}`,
    data: {
      userId: entry.userId ?? null,
      workspaceId: entry.workspaceId ?? null,
      action: entry.action,
      targetType: entry.targetType ?? null,
      targetId: entry.targetId ?? null,
      meta: entry.meta ? JSON.stringify(entry.meta) : null,
      createdAt: now,
    },
  };
}

export interface NewAccount {
  userId: string;
  orgId: string;
  workspaceId: string;
  email: string;
  passwordHash: string;
  displayName: string;
  now: number;
  session: { id: string; tokenHash: string; expiresAt: number; userAgent: string | null };
}

/** Todas as escritas do cadastro. O `create` do e-mail faz o lote inteiro falhar se já existir. */
export async function registerWrites(a: NewAccount): Promise<Write[]> {
  const { now } = a;
  return [
    { op: 'create', path: await emailPath(a.email), data: { userId: a.userId } },
    {
      op: 'create',
      path: userPath(a.userId),
      data: {
        email: a.email,
        passwordHash: a.passwordHash,
        status: 'active',
        isPlatformAdmin: false,
        displayName: a.displayName,
        locale: 'pt',
        theme: 'system',
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      op: 'create',
      path: `organizations/${a.orgId}`,
      data: { name: a.displayName, kind: 'personal', ownerUserId: a.userId, createdAt: now },
    },
    {
      op: 'create',
      path: `organizations/${a.orgId}/members/${a.userId}`,
      data: { role: 'owner', createdAt: now },
    },
    {
      op: 'create',
      path: `users/${a.userId}/orgMemberships/${a.orgId}`,
      data: { role: 'owner', name: a.displayName, kind: 'personal', createdAt: now },
    },
    {
      op: 'create',
      path: `workspaces/${a.workspaceId}`,
      data: {
        organizationId: a.orgId,
        name: 'Pessoal',
        isPersonal: true,
        storageBytesUsed: 0,
        documentCount: 0,
        textCharsUsed: 0,
        createdAt: now,
      },
    },
    {
      op: 'create',
      path: wsMemberPath(a.workspaceId, a.userId),
      data: { role: 'owner', quotaBytes: null, createdAt: now },
    },
    {
      op: 'create',
      path: membershipPath(a.userId, a.workspaceId),
      data: { role: 'owner', name: 'Pessoal', isPersonal: true, createdAt: now },
    },
    sessionWrite(a.userId, a.session, now),
    auditWrite({ userId: a.userId, workspaceId: a.workspaceId, action: 'auth.register' }, now),
  ];
}

export function sessionWrite(
  userId: string,
  s: { id: string; tokenHash: string; expiresAt: number; userAgent: string | null },
  now: number,
): Write {
  return {
    op: 'create',
    path: sessionPath(s.tokenHash),
    data: {
      id: s.id,
      userId,
      createdAt: now,
      rotatedAt: now,
      expiresAt: s.expiresAt,
      userAgent: s.userAgent,
    },
  };
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  isPersonal: boolean;
  role: string;
}

/** Pessoal primeiro e ordem estável por nome: o front usa o primeiro como padrão. */
export async function listWorkspaces(fs: Firestore, userId: string): Promise<WorkspaceSummary[]> {
  const rows = await fs.query(`users/${userId}/memberships`);
  return rows
    .map((r) => ({
      id: r.id,
      name: r.data.name as string,
      isPersonal: r.data.isPersonal === true,
      role: r.data.role as string,
    }))
    .sort((a, b) => Number(b.isPersonal) - Number(a.isPersonal) || a.name.localeCompare(b.name));
}

export async function getMemberRole(
  fs: Firestore,
  workspaceId: string,
  userId: string,
): Promise<Role | null> {
  const d = await fs.get(wsMemberPath(workspaceId, userId));
  return d ? (d.role as Role) : null;
}

export interface RateLimitCounter {
  count: number;
  windowStart: number;
  lockedUntil: number | null;
}

export async function getRateLimit(fs: Firestore, key: string): Promise<RateLimitCounter | null> {
  const d = await fs.get(await rateLimitPath(key));
  return d
    ? {
        count: d.count as number,
        windowStart: d.windowStart as number,
        lockedUntil: (d.lockedUntil as number | null) ?? null,
      }
    : null;
}

export const orgMemberPath = (orgId: string, userId: string) =>
  `organizations/${orgId}/members/${userId}`;
export const orgMembershipPath = (userId: string, orgId: string) =>
  `users/${userId}/orgMemberships/${orgId}`;
export const inviteTokenPath = (tokenHash: string) => `inviteTokens/${tokenHash}`;
export const invitePath = (wsId: string, inviteId: string) =>
  `workspaces/${wsId}/invites/${inviteId}`;

/** Nome de exibição de vários usuários (1 leitura cada; listas pequenas por workspace). */
export async function getUsers(fs: Firestore, ids: string[]): Promise<Map<string, UserRecord>> {
  const uniq = [...new Set(ids)];
  const rows = await Promise.all(uniq.map((id) => getUser(fs, id)));
  return new Map(rows.filter((u): u is UserRecord => u !== null).map((u) => [u.id, u]));
}

/** Escritas de um workspace novo: documento, vínculo do dono e a cópia usada na listagem. */
export function newWorkspaceWrites(a: {
  workspaceId: string;
  orgId: string;
  name: string;
  ownerId: string;
  now: number;
}): Write[] {
  return [
    {
      op: 'create',
      path: `workspaces/${a.workspaceId}`,
      data: {
        organizationId: a.orgId,
        name: a.name,
        isPersonal: false,
        storageBytesUsed: 0,
        documentCount: 0,
        textCharsUsed: 0,
        createdAt: a.now,
      },
    },
    {
      op: 'create',
      path: wsMemberPath(a.workspaceId, a.ownerId),
      data: { role: 'owner', quotaBytes: null, createdAt: a.now },
    },
    {
      op: 'create',
      path: membershipPath(a.ownerId, a.workspaceId),
      data: { role: 'owner', name: a.name, isPersonal: false, createdAt: a.now },
    },
  ];
}

/**
 * Conta uma tentativa na janela; devolve `false` quando o limite já foi atingido.
 * `exact`: transação (simultâneas não furam o limite, mas disputam o mesmo documento).
 * shortcut: sem `exact` é leitura+gravação simples, pode deixar passar poucas tentativas
 * em rajada; basta para cadastro/login e não trava cadastros concorrentes.
 */
export async function hitRateLimit(
  fs: Firestore,
  key: string,
  max: number,
  windowMs: number,
  exact = false,
): Promise<boolean> {
  const path = await rateLimitPath(key);
  const now = Date.now();
  const step = (row: Doc | null): Doc | null => {
    if (!row || (row.windowStart as number) <= now - windowMs) {
      return { count: 1, windowStart: now, lockedUntil: null };
    }
    return (row.count as number) >= max ? null : { ...row, count: (row.count as number) + 1 };
  };
  if (!exact) {
    const data = step(await fs.get(path));
    if (data) await fs.set(path, data);
    return data !== null;
  }
  return fs.transaction(async (tx) => {
    const data = step(await tx.get(path));
    if (data) tx.write({ op: 'set', path, data });
    return data !== null;
  });
}
