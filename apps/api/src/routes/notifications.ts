/** Notificações in-app (Fase 6). Sem Web Push nem e-mail (dependem de serviços externos). */
import { Hono } from 'hono';
import { z } from 'zod';
import type { Write } from '../firestore/client';
import { requireFirestore } from '../firestoreDeps';
import { parseBody } from '../http';
import { requireAuth } from '../middleware/auth';
import type { AppVariables } from '../types';

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export const notificationRoutes = new Hono<{ Variables: AppVariables }>();
notificationRoutes.use('*', requireAuth);

/** users/{uid}/notifications/{id} → { kind, body, readAt, createdAt } */
notificationRoutes.get('/', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const base = `users/${c.get('user').id}/notifications`;
  const [rows, unread] = await Promise.all([
    fs.query(base, { orderBy: [{ field: 'createdAt', dir: 'desc' }], limit: 50 }),
    fs.count(base, [{ field: 'readAt', op: '==', value: null }]),
  ]);
  return c.json({
    notifications: rows.map((r) => ({
      id: r.id,
      kind: r.data.kind as string,
      data: parseJson(r.data.body as string),
      readAt: (r.data.readAt as number | null) ?? null,
      createdAt: r.data.createdAt as number,
    })),
    unread,
  });
});

const readSchema = z.strictObject({ ids: z.array(z.string().max(64)).max(100).optional() });

/** Marca como lidas as indicadas (ou todas, se `ids` não vier). Só as do próprio usuário. */
notificationRoutes.post('/read', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const base = `users/${c.get('user').id}/notifications`;
  const { ids } = await parseBody(c, readSchema);
  const now = Date.now();
  // O caminho já contém o id do usuário: ids de outras pessoas simplesmente não existem aqui.
  const pending = ids
    ? (await Promise.all(ids.map(async (id) => ({ id, doc: await fs.get(`${base}/${id}`) }))))
        .filter((r) => r.doc && r.doc.readAt === null)
        .map((r) => r.id)
    : (
        await fs.query(base, { where: [{ field: 'readAt', op: '==', value: null }], limit: 500 })
      ).map((r) => r.id);
  const writes: Write[] = pending.map((id) => ({
    op: 'update',
    path: `${base}/${id}`,
    data: { readAt: now },
  }));
  if (writes.length) await fs.commit(writes);
  return c.json({ ok: true });
});
