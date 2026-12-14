import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import {
  loginSchema,
  registerSchema,
  TERMS_VERSION,
  termsAcceptanceSchema,
} from '@docupilot/shared';
import { hashPassword, verifyPassword } from '../auth/password';
import { cookieName, destroySession, newSessionValues } from '../auth/session';
import { verifyTurnstile } from '../auth/turnstile';
import { AppError } from '../errors';
import { FirestoreError, type Write } from '../firestore/client';
import { requireFirestore } from '../firestoreDeps';
import { clientIp, parseBody } from '../http';
import { clearSessionCookie, requireAuth, setSessionCookie } from '../middleware/auth';
import {
  auditWrite,
  findUserByEmail,
  getRateLimit,
  listWorkspaces,
  rateLimitPath,
  registerWrites,
  sessionWrite,
  termsAcceptWrites,
} from '../store/identity';
import type { AppVariables } from '../types';

export const authRoutes = new Hono<{ Variables: AppVariables }>();

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;

let dummyHash: Promise<string> | undefined;
/** Hash descartável para igualar o tempo de resposta quando o e-mail não existe. */
function getDummyHash(iterations: number): Promise<string> {
  dummyHash ??= hashPassword('dummy-password-for-timing', iterations);
  return dummyHash;
}

authRoutes.post('/register', async (c) => {
  const deps = c.get('deps');
  const { config } = deps;
  const fs = requireFirestore(deps);
  const input = await parseBody(c, registerSchema);
  await verifyTurnstile(config, input.turnstileToken, clientIp(c));

  if (await findUserByEmail(fs, input.email)) {
    throw new AppError('CONFLICT', 409, 'E-mail já cadastrado.');
  }

  const now = Date.now();
  const userId = crypto.randomUUID();
  const orgId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  const passwordHash = await hashPassword(input.password, config.pbkdf2Iterations);
  const session = await newSessionValues(now, c.req.header('user-agent') ?? null);

  try {
    // Atômico; o `create` do documento de e-mail falha se outro cadastro igual chegou antes.
    await fs.commit(
      await registerWrites({
        userId,
        orgId,
        workspaceId,
        email: input.email,
        passwordHash,
        displayName: input.displayName,
        termsVersion: input.termsVersion,
        now,
        session,
      }),
    );
  } catch (err) {
    if (err instanceof FirestoreError && err.isAlreadyExists) {
      throw new AppError('CONFLICT', 409, 'E-mail já cadastrado.');
    }
    throw err;
  }

  setSessionCookie(c, config.environment, session.token);
  return c.json(
    { user: { id: userId, email: input.email, displayName: input.displayName }, workspaceId },
    201,
  );
});

authRoutes.post('/login', async (c) => {
  const deps = c.get('deps');
  const { config } = deps;
  const fs = requireFirestore(deps);
  const input = await parseBody(c, loginSchema);
  await verifyTurnstile(config, input.turnstileToken, clientIp(c));

  const now = Date.now();
  const counterKey = `login:${input.email}`;
  const counter = await getRateLimit(fs, counterKey);
  if (counter?.lockedUntil && counter.lockedUntil > now) {
    throw new AppError('RATE_LIMITED', 429, 'Muitas tentativas. Tente novamente mais tarde.');
  }

  const user = await findUserByEmail(fs, input.email);
  const valid = await verifyPassword(
    input.password,
    user?.passwordHash ?? (await getDummyHash(config.pbkdf2Iterations)),
  );

  if (!user || !valid || user.status !== 'active') {
    const windowFresh = counter && now - counter.windowStart <= WINDOW_MS;
    const count = windowFresh ? counter.count + 1 : 1;
    const lockedUntil = count >= MAX_FAILURES ? now + WINDOW_MS : null;
    await fs.set(await rateLimitPath(counterKey), {
      count,
      windowStart: windowFresh ? counter.windowStart : now,
      lockedUntil,
    });
    throw new AppError('UNAUTHENTICATED', 401, 'E-mail ou senha inválidos.');
  }

  const session = await newSessionValues(now, c.req.header('user-agent') ?? null);
  const writes: Write[] = [
    sessionWrite(user.id, session, now),
    auditWrite({ userId: user.id, action: 'auth.login' }, now),
  ];
  if (counter) writes.push({ op: 'delete', path: await rateLimitPath(counterKey) });
  await fs.commit(writes);

  setSessionCookie(c, config.environment, session.token);
  return c.json({
    user: { id: user.id, email: input.email },
    workspaces: await listWorkspaces(fs, user.id),
  });
});

authRoutes.post('/logout', requireAuth, async (c) => {
  const deps = c.get('deps');
  const fs = requireFirestore(deps);
  const token = getCookie(c, cookieName(deps.config.environment));
  if (token) await destroySession(fs, token);
  await fs.commit([auditWrite({ userId: c.get('user').id, action: 'auth.logout' })]);
  clearSessionCookie(c, deps.config.environment);
  return c.json({ ok: true });
});

authRoutes.get('/me', requireAuth, async (c) => {
  const user = c.get('user');
  return c.json({
    user: {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      isPlatformAdmin: user.isPlatformAdmin,
      // Falso para quem aceitou uma versão anterior (ou nenhuma): o front pede o novo aceite.
      termsAccepted: user.termsVersion === TERMS_VERSION,
    },
    termsVersion: TERMS_VERSION,
    workspaces: await listWorkspaces(requireFirestore(c.get('deps')), user.id),
  });
});

/** Novo aceite dos termos (quem se cadastrou antes da versão vigente). */
authRoutes.post('/terms/accept', requireAuth, async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const user = c.get('user');
  const { termsVersion } = await parseBody(c, termsAcceptanceSchema);
  if (user.termsVersion !== termsVersion) {
    await fs.commit(termsAcceptWrites(user.id, termsVersion));
  }
  return c.json({ termsAccepted: true, termsVersion });
});
