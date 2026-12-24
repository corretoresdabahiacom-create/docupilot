import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import { AppError } from './errors';
import { csrfOrigin } from './middleware/origin';
import { analysisRoutes } from './routes/analysis';
import { authRoutes } from './routes/auth';
import { healthRoutes } from './routes/health';
import { consentRoutes } from './routes/consents';
import { documentRoutes } from './routes/documents';
import { folderRoutes } from './routes/folders';
import { generatedRoutes } from './routes/generated';
import { workflowRoutes } from './routes/workflows';
import { notificationRoutes } from './routes/notifications';
import { profileRoutes } from './routes/profiles';
import { searchRoutes } from './routes/search';
import { teamRoutes } from './routes/teams';
import { adminRoutes } from './routes/admin';
import { reportRoutes } from './routes/reports';
import { uploadRoutes } from './routes/uploads';
import type { AppDeps, AppVariables } from './types';

export function createApp(deps: AppDeps) {
  const app = new Hono<{ Variables: AppVariables }>().basePath('/api');

  app.use('*', async (c, next) => {
    c.set('deps', deps);
    await next();
  });
  app.use('*', secureHeaders());
  // Sem banco configurado (R4) nada funciona de verdade: só /health responde, informando o motivo.
  app.use('*', async (c, next) => {
    if (deps.config.databaseConfigured === false && !c.req.path.endsWith('/health')) {
      if (c.req.path.includes('/billing/')) return next();
      return c.json(
        {
          error: {
            code: 'SERVICE_NOT_CONFIGURED',
            message:
              'O banco de dados (Firestore) ainda não foi configurado (FIREBASE_PROJECT_ID / FIREBASE_SERVICE_ACCOUNT).',
          },
        },
        503,
      );
    }
    await next();
  });
  // IDs na URL nunca contêm `/` nem `..` (um `%2F` viraria outro caminho no banco): 404 antes de rotear.
  app.use('*', async (c, next) => {
    const bad = c.req.path.split('/').some((raw) => {
      try {
        const s = decodeURIComponent(raw);
        return (
          s === '..' || s === '.' || /[/\\%]/.test(s) || [...s].some((ch) => ch.charCodeAt(0) < 32)
        );
      } catch {
        return true;
      }
    });
    if (bad)
      return c.json({ error: { code: 'NOT_FOUND', message: 'Recurso não encontrado.' } }, 404);
    await next();
  });
  app.use('*', csrfOrigin);
  // Cadastro/login só recebem JSON minúsculo: barra corpo gigante antes de lê-lo (413).
  app.use(
    '/auth/*',
    bodyLimit({
      maxSize: 16 * 1024,
      onError: (c) =>
        c.json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Corpo grande demais.' } }, 413),
    }),
  );

  // Monetização desligada (R7): qualquer rota de cobrança responde 404.
  app.all('/billing/*', (c) =>
    c.json({ error: { code: 'NOT_FOUND', message: 'Recurso não encontrado.' } }, 404),
  );

  app.route('/', healthRoutes);
  app.route('/auth', authRoutes);
  app.route('/workspaces', uploadRoutes);
  app.route('/workspaces', folderRoutes);
  app.route('/workspaces', documentRoutes);
  app.route('/workspaces', analysisRoutes);
  app.route('/workspaces', searchRoutes);
  app.route('/workspaces', generatedRoutes);
  app.route('/workspaces', workflowRoutes);
  app.route('/', teamRoutes);
  app.route('/admin', adminRoutes);
  app.route('/reports', reportRoutes);
  app.route('/me/consents', consentRoutes);
  app.route('/me/profiles', profileRoutes);
  app.route('/me/notifications', notificationRoutes);

  app.notFound((c) =>
    c.json({ error: { code: 'NOT_FOUND', message: 'Recurso não encontrado.' } }, 404),
  );
  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        },
        err.status as 400,
      );
    }
    // Não registra corpo nem cabeçalhos: apenas o tipo do erro.
    console.error('unhandled', err instanceof Error ? err.name : 'unknown');
    return c.json({ error: { code: 'INTERNAL', message: 'Erro interno.' } }, 500);
  });
  return app;
}
