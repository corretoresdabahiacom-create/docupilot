import { MAX_ITERATIONS } from './auth/password';
import { createApp } from './app';
import { runRetention } from './retention';
import { buildFirestore } from './firestore/factory';
import { createStorage } from './storage';
import type { AppConfig, Env } from './types';

function buildConfig(env: Env): AppConfig {
  const iterations = Number(env.PBKDF2_ITERATIONS ?? MAX_ITERATIONS);
  return {
    environment: env.ENVIRONMENT === 'development' ? 'development' : 'production',
    allowedOrigins: (env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    turnstileSecret: env.TURNSTILE_SECRET,
    piiKey: env.PII_ENCRYPTION_KEY,
    databaseConfigured: Boolean(buildFirestore(env)),
    pbkdf2Iterations: Number.isFinite(iterations) && iterations > 0 ? iterations : MAX_ITERATIONS,
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Sem Firestore configurado a API não finge funcionar (R4): `createApp` responde 503 nas
    // rotas que dependem do banco e `/health` informa `database.configured=false`.
    const app = createApp({
      fs: buildFirestore(env),
      storage: createStorage(env),
      config: buildConfig(env),
    });
    return app.fetch(request, env, ctx);
  },
  /** Rotina diária de retenção (cron do wrangler.toml): auditoria, sessões, convites, denúncias. */
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    const fs = buildFirestore(env);
    if (!fs) return; // sem Firestore configurado não há o que limpar (R4)
    await runRetention(fs, Date.now());
  },
} satisfies ExportedHandler<Env>;
