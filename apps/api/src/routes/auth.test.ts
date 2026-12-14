import { beforeEach, describe, expect, it } from 'vitest';
import { TERMS_VERSION } from '@docupilot/shared';
import {
  Client,
  PASSWORD,
  TERMS,
  createTestEnv,
  registerUser,
  schema,
  type TestEnv,
} from '../test/helpers';

let env: TestEnv;
beforeEach(async () => {
  env = await createTestEnv();
});

describe('cadastro', () => {
  it('cria usuário, organização pessoal, workspace pessoal e sessão', async () => {
    const { client, workspaceId } = await registerUser(env, 'ana@example.com', 'Ana');
    expect(client.cookie).toMatch(/^dp_session=/);
    const me = await client.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.json.user.email).toBe('ana@example.com');
    expect(me.json.workspaces).toEqual([
      { id: workspaceId, name: 'Pessoal', isPersonal: true, role: 'owner' },
    ]);
    const orgs = await env.db.select().from(schema.organizations);
    expect(orgs).toHaveLength(1);
    expect(orgs[0]?.kind).toBe('personal');
  });

  it('cookie é HttpOnly e SameSite=Lax', async () => {
    const c = new Client(env);
    const res = await c.post('/api/auth/register', {
      email: 'b@example.com',
      password: PASSWORD,
      displayName: 'B',
      ...TERMS,
    });
    const set = res.headers.get('set-cookie') ?? '';
    expect(set).toContain('HttpOnly');
    expect(set).toContain('SameSite=Lax');
  });

  it('em produção o cookie usa prefixo __Host- e Secure', async () => {
    const prod = await createTestEnv({
      config: {
        environment: 'production',
        turnstileSecret: 's',
        fetchImpl: (async () => new Response(JSON.stringify({ success: true }))) as typeof fetch,
      },
    });
    const c = new Client(prod);
    const res = await c.post('/api/auth/register', {
      email: 'p@example.com',
      password: PASSWORD,
      displayName: 'P',
      ...TERMS,
      turnstileToken: 't',
    });
    const set = res.headers.get('set-cookie') ?? '';
    expect(set).toContain('__Host-dp_session=');
    expect(set).toContain('Secure');
  });

  it('dois cadastros simultâneos com o mesmo e-mail: só um vence, o outro recebe 409', async () => {
    const body = { email: 'corrida@example.com', password: PASSWORD, displayName: 'C', ...TERMS };
    const results = await Promise.all(
      Array.from({ length: 4 }, () => new Client(env).post('/api/auth/register', body)),
    );
    const codes = results.map((r) => r.status).sort();
    expect(codes).toEqual([201, 409, 409, 409]);
    expect(await env.fs.query('users')).toHaveLength(1);
  });

  it('não armazena a senha nem o token em claro', async () => {
    const { client, userId } = await registerUser(env, 'c@example.com');
    const u = (await env.fs.get(`users/${userId}`))!;
    expect(u.passwordHash).not.toContain(PASSWORD);
    const token = client.cookie.split('=')[1]!;
    // o id do documento da sessão é o hash do token; o token em claro não existe no banco
    const sessions = await env.fs.query('sessions');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.id).not.toBe(token);
    expect(sessions[0]!.id).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(sessions[0]!.data)).not.toContain(token);
  });

  it('rejeita e-mail duplicado e senha curta', async () => {
    await registerUser(env, 'd@example.com');
    const c = new Client(env);
    const dup = await c.post('/api/auth/register', {
      email: 'D@example.com',
      password: PASSWORD,
      displayName: 'D',
      ...TERMS,
    });
    expect(dup.status).toBe(409);
    const weak = await c.post('/api/auth/register', {
      email: 'e@example.com',
      password: 'curta',
      displayName: 'E',
      ...TERMS,
    });
    expect(weak.status).toBe(400);
    expect(weak.json.error.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(weak.json)).not.toContain('curta');
  });
});

describe('login e sessão', () => {
  it('autentica com credenciais corretas', async () => {
    await registerUser(env, 'f@example.com');
    const c = new Client(env);
    const res = await c.post('/api/auth/login', { email: 'f@example.com', password: PASSWORD });
    expect(res.status).toBe(200);
    expect((await c.get('/api/auth/me')).status).toBe(200);
  });

  it('usa a mesma resposta para senha errada e e-mail inexistente', async () => {
    await registerUser(env, 'g@example.com');
    const c = new Client(env);
    const wrong = await c.post('/api/auth/login', {
      email: 'g@example.com',
      password: 'senha-errada-qualquer',
    });
    const ghost = await c.post('/api/auth/login', {
      email: 'nao@example.com',
      password: 'senha-errada-qualquer',
    });
    expect(wrong.status).toBe(401);
    expect(ghost.status).toBe(401);
    expect(wrong.json).toEqual(ghost.json);
  });

  it('bloqueia após 5 falhas e libera o contador no sucesso depois do bloqueio expirar', async () => {
    await registerUser(env, 'h@example.com');
    const c = new Client(env);
    for (let i = 0; i < 5; i++) {
      expect(
        (await c.post('/api/auth/login', { email: 'h@example.com', password: 'errada-errada-1' }))
          .status,
      ).toBe(401);
    }
    const locked = await c.post('/api/auth/login', { email: 'h@example.com', password: PASSWORD });
    expect(locked.status).toBe(429);
    expect(locked.json.error.code).toBe('RATE_LIMITED');
    for (const r of await env.fs.query('rateLimits')) {
      await env.fs.update(`rateLimits/${r.id}`, { lockedUntil: Date.now() - 1 });
    }
    expect(
      (await c.post('/api/auth/login', { email: 'h@example.com', password: PASSWORD })).status,
    ).toBe(200);
    expect(await env.fs.query('rateLimits')).toHaveLength(0);
  });

  it('logout invalida a sessão no servidor', async () => {
    const { client } = await registerUser(env, 'i@example.com');
    const old = client.cookie;
    expect((await client.post('/api/auth/logout')).status).toBe(200);
    const replay = new Client(env);
    replay.cookie = old;
    expect((await replay.get('/api/auth/me')).status).toBe(401);
  });

  it('exige sessão nas rotas protegidas', async () => {
    expect((await new Client(env).get('/api/auth/me')).status).toBe(401);
  });

  it('rejeita sessão expirada', async () => {
    const { client } = await registerUser(env, 'j@example.com');
    for (const r of await env.fs.query('sessions')) {
      await env.fs.update(`sessions/${r.id}`, { expiresAt: Date.now() - 1 });
    }
    expect((await client.get('/api/auth/me')).status).toBe(401);
  });

  it('rotaciona o token após 24h e o token antigo deixa de valer', async () => {
    const { client } = await registerUser(env, 'k@example.com');
    const before = client.cookie;
    for (const r of await env.fs.query('sessions')) {
      await env.fs.update(`sessions/${r.id}`, { rotatedAt: Date.now() - 25 * 60 * 60 * 1000 });
    }
    expect((await client.get('/api/auth/me')).status).toBe(200);
    expect(client.cookie).not.toBe(before);
    const stale = new Client(env);
    stale.cookie = before;
    expect((await stale.get('/api/auth/me')).status).toBe(401);
  });

  it('não permite login de usuário suspenso', async () => {
    const { userId } = await registerUser(env, 'l@example.com');
    await env.fs.update(`users/${userId}`, { status: 'suspended' });
    const res = await new Client(env).post('/api/auth/login', {
      email: 'l@example.com',
      password: PASSWORD,
    });
    expect(res.status).toBe(401);
  });
});

describe('proteção CSRF por origem', () => {
  it('bloqueia POST sem Origin e sem cabeçalho de cliente', async () => {
    const res = await env.app.request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@example.com', password: 'x' }),
    });
    expect(res.status).toBe(403);
  });
  it('bloqueia Origin não permitido e aceita o permitido', async () => {
    const c = new Client(env);
    const body = { email: 'm@example.com', password: PASSWORD, displayName: 'M', ...TERMS };
    expect((await c.post('/api/auth/register', body, { origin: 'https://evil.test' })).status).toBe(
      403,
    );
    expect((await c.post('/api/auth/register', body, { origin: 'https://app.test' })).status).toBe(
      201,
    );
  });
});

describe('Turnstile', () => {
  it('em produção sem segredo recusa com SERVICE_NOT_CONFIGURED', async () => {
    const prod = await createTestEnv({ config: { environment: 'production' } });
    const res = await new Client(prod).post('/api/auth/register', {
      email: 'n@example.com',
      password: PASSWORD,
      displayName: 'N',
      ...TERMS,
    });
    expect(res.status).toBe(503);
    expect(res.json.error.code).toBe('SERVICE_NOT_CONFIGURED');
  });
  it('com segredo, exige token e respeita o resultado da verificação', async () => {
    const ok = await createTestEnv({
      config: {
        turnstileSecret: 's',
        fetchImpl: (async () => new Response(JSON.stringify({ success: true }))) as typeof fetch,
      },
    });
    const bad = await createTestEnv({
      config: {
        turnstileSecret: 's',
        fetchImpl: (async () => new Response(JSON.stringify({ success: false }))) as typeof fetch,
      },
    });
    const body = { email: 'o@example.com', password: PASSWORD, displayName: 'O', ...TERMS };
    expect((await new Client(ok).post('/api/auth/register', body)).status).toBe(400);
    expect(
      (await new Client(ok).post('/api/auth/register', { ...body, turnstileToken: 't' })).status,
    ).toBe(201);
    expect(
      (await new Client(bad).post('/api/auth/register', { ...body, turnstileToken: 't' })).status,
    ).toBe(400);
  });
});

describe('monetização desligada', () => {
  it('rotas /billing/* respondem 404 e a flag está desligada', async () => {
    const c = new Client(env);
    expect((await c.get('/api/billing/checkout')).status).toBe(404);
    expect((await c.post('/api/billing/subscribe', {})).status).toBe(404);
    const health = await c.get('/api/health');
    expect(health.json.flags.monetization_enabled).toBe(false);
    expect(health.json.storage.configured).toBe(true);
  });
  it('health informa armazenamento não configurado', async () => {
    const none = await createTestEnv({ storage: false });
    expect((await new Client(none).get('/api/health')).json.storage).toEqual({
      configured: false,
      provider: null,
    });
  });
});

describe('aceite dos termos', () => {
  it('cadastro sem aceite (ou com versão antiga) é recusado e não cria nada', async () => {
    const c = new Client(env);
    const base = { email: 'semaceite@example.com', password: PASSWORD, displayName: 'S' };
    for (const body of [
      base,
      { ...base, acceptTerms: false, termsVersion: TERMS_VERSION },
      { ...base, acceptTerms: true, termsVersion: '2000-01-01' },
    ]) {
      const res = await c.post('/api/auth/register', body);
      expect(res.status).toBe(400);
      expect(res.json.error.code).toBe('VALIDATION_ERROR');
    }
    expect(await env.fs.query('users')).toHaveLength(0);
  });

  it('cadastro grava versão e data do aceite, com auditoria', async () => {
    const { client, userId } = await registerUser(env, 'aceite@example.com');
    const u = (await env.fs.get(`users/${userId}`))!;
    expect(u.termsVersion).toBe(TERMS_VERSION);
    expect(typeof u.termsAcceptedAt).toBe('number');
    const me = await client.get('/api/auth/me');
    expect(me.json.user.termsAccepted).toBe(true);
    expect(me.json.termsVersion).toBe(TERMS_VERSION);
    const logs = await env.fs.query('auditLogs');
    expect(logs.some((l) => l.data.action === 'legal.terms_accepted')).toBe(true);
  });

  it('quem aceitou versão anterior precisa aceitar de novo', async () => {
    const { client, userId } = await registerUser(env, 'antigo@example.com');
    await env.fs.update(`users/${userId}`, { termsVersion: '2020-01-01' });
    expect((await client.get('/api/auth/me')).json.user.termsAccepted).toBe(false);

    const recusa = await client.post('/api/auth/terms/accept', { acceptTerms: false });
    expect(recusa.status).toBe(400);

    const ok = await client.post('/api/auth/terms/accept', {
      acceptTerms: true,
      termsVersion: TERMS_VERSION,
    });
    expect(ok.status).toBe(200);
    expect((await client.get('/api/auth/me')).json.user.termsAccepted).toBe(true);
    expect((await env.fs.get(`users/${userId}`))!.termsVersion).toBe(TERMS_VERSION);
  });

  it('aceitar termos exige sessão', async () => {
    const res = await new Client(env).post('/api/auth/terms/accept', {
      acceptTerms: true,
      termsVersion: TERMS_VERSION,
    });
    expect(res.status).toBe(401);
  });
});
