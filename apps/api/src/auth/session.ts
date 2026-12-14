import { SESSION_TTL_DAYS } from '@docupilot/shared';
import type { Firestore } from '../firestore/client';
import { getUser, sessionPath, sessionWrite } from '../store/identity';
import type { AuthUser } from '../types';
import { randomToken, sha256Hex } from './crypto';

const DAY_MS = 24 * 60 * 60 * 1000;
export const ROTATE_AFTER_MS = DAY_MS;

export function cookieName(environment: string): string {
  // O prefixo __Host- exige Secure; em desenvolvimento (http) usa nome simples.
  return environment === 'production' ? '__Host-dp_session' : 'dp_session';
}

export interface NewSession {
  token: string;
  id: string;
  tokenHash: string;
  expiresAt: number;
  userAgent: string | null;
}

export async function newSessionValues(now: number, userAgent: string | null): Promise<NewSession> {
  const token = randomToken(32);
  return {
    token,
    id: crypto.randomUUID(),
    tokenHash: await sha256Hex(token),
    expiresAt: now + SESSION_TTL_DAYS * DAY_MS,
    userAgent,
  };
}

export interface ResolvedSession {
  user: AuthUser;
  sessionId: string;
  /** Presente quando o token foi rotacionado: o cookie precisa ser reescrito. */
  rotatedToken?: string;
}

/** 2 leituras (sessão + usuário); só escreve quando rotaciona (no máximo 1 vez por dia). */
export async function resolveSession(
  fs: Firestore,
  token: string,
  now: number,
): Promise<ResolvedSession | null> {
  const tokenHash = await sha256Hex(token);
  const s = await fs.get(sessionPath(tokenHash));
  if (!s || (s.expiresAt as number) <= now) return null;
  const u = await getUser(fs, s.userId as string);
  if (!u || u.status !== 'active') return null;

  const user: AuthUser = {
    id: u.id,
    email: u.email,
    displayName: u.displayName,
    isPlatformAdmin: u.isPlatformAdmin,
    termsVersion: u.termsVersion,
  };
  const sessionId = s.id as string;
  if (now - (s.rotatedAt as number) < ROTATE_AFTER_MS) return { user, sessionId };

  // Rotação atômica: cria a sessão com o token novo e apaga a antiga.
  const fresh = randomToken(32);
  const freshHash = await sha256Hex(fresh);
  const expiresAt = now + SESSION_TTL_DAYS * DAY_MS;
  const create = sessionWrite(
    u.id,
    { id: sessionId, tokenHash: freshHash, expiresAt, userAgent: (s.userAgent as string) ?? null },
    now,
  );
  await fs.commit([create, { op: 'delete', path: sessionPath(tokenHash) }]);
  return { user, sessionId, rotatedToken: fresh };
}

export async function destroySession(fs: Firestore, token: string): Promise<void> {
  await fs.delete(sessionPath(await sha256Hex(token)));
}
