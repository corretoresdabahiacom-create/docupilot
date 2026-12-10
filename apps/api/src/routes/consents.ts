import { Hono } from 'hono';
import { consentSchema, CONSENT_PURPOSES } from '@docupilot/shared';
import type { Firestore } from '../firestore/client';
import { requireFirestore } from '../firestoreDeps';
import { parseBody } from '../http';
import { requireAuth } from '../middleware/auth';
import { auditWrite } from '../store/identity';
import type { AppVariables } from '../types';

export const consentRoutes = new Hono<{ Variables: AppVariables }>();
consentRoutes.use('*', requireAuth);

const PROVIDERS: Record<string, string> = {
  browser_ocr: 'tesseract.js (navegador)',
  pii_profile: 'DocuPilot (Firestore, criptografado)',
};

/** users/{uid}/consents/{purpose} → { provider, grantedAt, revokedAt } (revogar mantém o registro). */
const consentPath = (userId: string, purpose: string) => `users/${userId}/consents/${purpose}`;

export async function hasActiveConsent(
  fs: Firestore,
  userId: string,
  purpose: string,
): Promise<boolean> {
  const d = await fs.get(consentPath(userId, purpose));
  return Boolean(d) && d!.revokedAt === null;
}

consentRoutes.get('/', async (c) => {
  const rows = await requireFirestore(c.get('deps')).query(`users/${c.get('user').id}/consents`, {
    where: [{ field: 'revokedAt', op: '==', value: null }],
  });
  return c.json({
    consents: rows.map((r) => ({ purpose: r.id, grantedAt: r.data.grantedAt as number })),
  });
});

consentRoutes.post('/', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const user = c.get('user');
  const { purpose } = await parseBody(c, consentSchema);
  if (await hasActiveConsent(fs, user.id, purpose)) return c.json({ purpose, granted: true });
  await fs.commit([
    {
      op: 'set',
      path: consentPath(user.id, purpose),
      data: { provider: PROVIDERS[purpose] ?? null, grantedAt: Date.now(), revokedAt: null },
    },
    auditWrite({ userId: user.id, action: 'consent.granted', meta: { purpose } }),
  ]);
  return c.json({ purpose, granted: true }, 201);
});

consentRoutes.delete('/:purpose', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const user = c.get('user');
  const purpose = c.req.param('purpose');
  if (!(CONSENT_PURPOSES as readonly string[]).includes(purpose)) {
    return c.json({ error: { code: 'NOT_FOUND', message: 'Recurso não encontrado.' } }, 404);
  }
  const now = Date.now();
  const writes = (await hasActiveConsent(fs, user.id, purpose))
    ? [{ op: 'update' as const, path: consentPath(user.id, purpose), data: { revokedAt: now } }]
    : [];
  await fs.commit([
    ...writes,
    auditWrite({ userId: user.id, action: 'consent.revoked', meta: { purpose } }),
  ]);
  return c.json({ purpose, granted: false });
});
