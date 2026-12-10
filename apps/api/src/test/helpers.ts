import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { eq } from 'drizzle-orm';
import { createApp } from '../app';
import * as schema from '../db/schema';
import { emulatorTokenProvider } from '../firestore/auth';
import { Firestore } from '../firestore/client';
import { membershipPath, wsMemberPath } from '../store/identity';
import { MemoryStorage } from '../storage/memory';
import type { AppConfig, Db } from '../types';

export interface TestEnv {
  app: ReturnType<typeof createApp>;
  db: Db;
  fs: Firestore;
  storage: MemoryStorage | null;
  config: AppConfig;
}

export async function createTestEnv(
  opts: { storage?: boolean; config?: Partial<AppConfig> } = {},
): Promise<TestEnv> {
  // Postgres de verdade (WASM) em memória: mesmas migrations que vão para o Supabase.
  const client = new PGlite();
  const db = drizzle(client, { schema }) as unknown as Db;
  await migrate(db as unknown as Parameters<typeof migrate>[0], {
    migrationsFolder: new URL('../../migrations', import.meta.url).pathname,
  });
  // Firestore: um projeto do emulador por teste (isolamento total, sem limpeza). Exige o emulador
  // de pé (`pnpm test` já o inicia); sem ele, falha com instrução clara.
  const host = process.env.FIRESTORE_EMULATOR_HOST;
  if (!host) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST não definido: rode os testes com `pnpm --filter @docupilot/api test`.',
    );
  }
  const fs = new Firestore({
    projectId: `demo-t${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`,
    baseUrl: `http://${host}`,
    tokenProvider: emulatorTokenProvider,
  });
  const storage = opts.storage === false ? null : new MemoryStorage();
  const config: AppConfig = {
    environment: 'test',
    allowedOrigins: ['https://app.test'],
    pbkdf2Iterations: 1000,
    ...opts.config,
  };
  return { app: createApp({ db, fs, storage, config }), db, fs, storage, config };
}

/** Cliente de teste com jar de cookies. */
export class Client {
  cookie = '';
  constructor(private readonly env: TestEnv) {}

  async request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) {
    const h: Record<string, string> = { 'content-type': 'application/json', ...headers };
    if (method !== 'GET' && !('origin' in h) && !('x-requested-with' in h))
      h['x-requested-with'] = 'docupilot';
    if (this.cookie) h.cookie = this.cookie;
    const res = await this.env.app.request(`http://localhost${path}`, {
      method,
      headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) {
      const pair = set.split(';')[0] ?? '';
      this.cookie = pair.endsWith('=') ? '' : pair;
    }
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      json: text ? (JSON.parse(text) as any) : null,
    };
  }
  get = (path: string) => this.request('GET', path);
  post = (path: string, body?: unknown, headers?: Record<string, string>) =>
    this.request('POST', path, body, headers);
}

export const PASSWORD = 'correct horse battery staple';

export async function registerUser(env: TestEnv, email: string, name = 'Teste') {
  const client = new Client(env);
  const res = await client.post('/api/auth/register', {
    email,
    password: PASSWORD,
    displayName: name,
  });
  if (res.status !== 201)
    throw new Error(`register failed: ${res.status} ${JSON.stringify(res.json)}`);
  const userId = res.json.user.id as string;
  const workspaceId = res.json.workspaceId as string;
  await mirrorToLegacy(env, { userId, workspaceId, email, name });
  return { client, userId, workspaceId };
}

/**
 * TRANSITÓRIO (Fase 9): as rotas ainda não migradas leem usuários/workspaces do Postgres. Replica
 * aqui, só nos testes, o que o cadastro gravou no Firestore. Some quando a última rota migrar.
 */
async function mirrorToLegacy(
  env: TestEnv,
  a: { userId: string; workspaceId: string; email: string; name: string },
) {
  const ws = await env.fs.get(`workspaces/${a.workspaceId}`);
  const orgId = ws!.organizationId as string;
  await env.db
    .insert(schema.users)
    .values({ id: a.userId, email: a.email, passwordHash: 'espelho' });
  await env.db.insert(schema.userProfiles).values({ userId: a.userId, displayName: a.name });
  await env.db
    .insert(schema.organizations)
    .values({ id: orgId, name: a.name, kind: 'personal', ownerUserId: a.userId });
  await env.db
    .insert(schema.organizationMembers)
    .values({ organizationId: orgId, userId: a.userId, role: 'owner' });
  await env.db
    .insert(schema.workspaces)
    .values({ id: a.workspaceId, organizationId: orgId, name: 'Pessoal', isPersonal: true });
  await env.db
    .insert(schema.workspaceMembers)
    .values({ workspaceId: a.workspaceId, userId: a.userId, role: 'owner' });
}

/**
 * TRANSITÓRIO (Fase 9): replica no PGlite uma empresa/workspace e seus membros (que as rotas de
 * equipe gravam só no Firestore) para as rotas ainda não migradas. Idempotente.
 */
export async function syncWorkspaceToLegacy(env: TestEnv, workspaceId: string) {
  const ws = await env.fs.get(`workspaces/${workspaceId}`);
  if (!ws) return;
  const orgId = ws.organizationId as string;
  const org = await env.fs.get(`organizations/${orgId}`);
  const members = await env.fs.query(`workspaces/${workspaceId}/members`);
  await env.db
    .insert(schema.organizations)
    .values({
      id: orgId,
      name: org!.name as string,
      kind: org!.kind as string,
      ownerUserId: org!.ownerUserId as string,
    })
    .onConflictDoNothing();
  await env.db
    .insert(schema.workspaces)
    .values({
      id: workspaceId,
      organizationId: orgId,
      name: ws.name as string,
      isPersonal: ws.isPersonal === true,
    })
    .onConflictDoNothing();
  for (const m of members) {
    const role = m.data.role as string;
    const quotaBytes = (m.data.quotaBytes as number | null) ?? null;
    await env.db
      .insert(schema.organizationMembers)
      .values({ organizationId: orgId, userId: m.id, role })
      .onConflictDoNothing();
    await env.db
      .insert(schema.workspaceMembers)
      .values({ workspaceId, userId: m.id, role, quotaBytes })
      .onConflictDoUpdate({
        target: [schema.workspaceMembers.workspaceId, schema.workspaceMembers.userId],
        set: { role, quotaBytes },
      });
  }
}

export async function addMember(env: TestEnv, workspaceId: string, userId: string, role: string) {
  const ws = await env.fs.get(`workspaces/${workspaceId}`);
  const now = Date.now();
  await env.fs.commit([
    {
      op: 'set',
      path: wsMemberPath(workspaceId, userId),
      data: { role, quotaBytes: null, createdAt: now },
    },
    {
      op: 'set',
      path: membershipPath(userId, workspaceId),
      data: {
        role,
        name: (ws?.name as string) ?? 'Pessoal',
        isPersonal: ws?.isPersonal === true,
        createdAt: now,
      },
    },
  ]);
  await env.db.insert(schema.workspaceMembers).values({ workspaceId, userId, role });
}

/** Sobrescreve uma quota (`quota.<nome>`) como o painel admin faz. */
export async function setSetting(env: TestEnv, key: string, value: string) {
  await env.fs.set(`settings/${key}`, { value: Number(value), updatedAt: Date.now() });
}

/** Marca o usuário como administrador da plataforma (em produção: direto no documento). */
export async function makePlatformAdmin(env: TestEnv, userId: string) {
  await env.fs.update(`users/${userId}`, { isPlatformAdmin: true });
}

export const sha = 'a'.repeat(64);
export const pdfBytes = (n = 200) => {
  const b = new Uint8Array(n);
  b.set(new TextEncoder().encode('%PDF-1.7\n'));
  return b;
};
export { eq, schema };
