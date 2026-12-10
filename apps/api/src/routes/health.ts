import { Hono } from 'hono';
import { isPiiKeyValid } from '../crypto/pii';
import { loadFlags } from '../store/admin';
import type { AppVariables } from '../types';

export const healthRoutes = new Hono<{ Variables: AppVariables }>();

/** Estado real dos serviços (R4): nada é apresentado como operacional se não estiver configurado. */
healthRoutes.get('/health', async (c) => {
  const { fs, storage, config } = c.get('deps');
  const dbOk = config.databaseConfigured !== false;
  const flags = dbOk && fs ? await loadFlags(fs) : {};
  return c.json({
    status: dbOk ? 'ok' : 'degraded',
    database: { configured: dbOk, provider: 'firestore' },
    storage: { configured: storage !== null, provider: storage?.name ?? null },
    turnstile: { configured: Boolean(config.turnstileSecret) },
    pii: { configured: isPiiKeyValid(config.piiKey) },
    flags: flags,
  });
});
