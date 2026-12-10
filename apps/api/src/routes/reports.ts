import { Hono } from 'hono';
import { reportCreateSchema } from '@docupilot/shared';
import { sha256Hex } from '../auth/crypto';
import { verifyTurnstile } from '../auth/turnstile';
import { AppError } from '../errors';
import { requireFirestore } from '../firestoreDeps';
import { clientIp, parseBody } from '../http';
import { rateLimitPath } from '../store/identity';
import type { AppVariables } from '../types';

export const reportRoutes = new Hono<{ Variables: AppVariables }>();

const WINDOW_MS = 3_600_000;
const MAX_PER_WINDOW = 5;

/** Denúncia pública (sem login). Turnstile + limite por hora do IP (só o hash é guardado). */
reportRoutes.post('/', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { config } = c.get('deps');
  const input = await parseBody(c, reportCreateSchema);
  const ip = clientIp(c);
  await verifyTurnstile(config, input.turnstileToken, ip);

  const now = Date.now();
  const limitPath = await rateLimitPath(`report:${await sha256Hex(ip ?? 'unknown')}`);
  // Contagem e gravação juntas: duas denúncias simultâneas não furam o limite.
  const allowed = await fs.transaction(async (tx) => {
    const row = await tx.get(limitPath);
    const open = row && (row.windowStart as number) > now - WINDOW_MS;
    if (open && (row.count as number) >= MAX_PER_WINDOW) return false;
    tx.write({
      op: 'set',
      path: limitPath,
      data: open
        ? { ...row, count: (row.count as number) + 1 }
        : { count: 1, windowStart: now, lockedUntil: null },
    });
    return true;
  });
  if (!allowed) {
    throw new AppError('RATE_LIMITED', 429, 'Muitas denúncias. Tente novamente mais tarde.');
  }

  // Sempre 201: não revela se o conteúdo denunciado existe.
  await fs.create(`reports/${crypto.randomUUID()}`, {
    targetType: input.targetType,
    targetRef: input.targetRef,
    reason: input.reason,
    status: 'open',
    createdAt: now,
    ownerNotifiedAt: null,
    removalAfter: null,
    resolution: null,
    resolvedBy: null,
    resolvedAt: null,
  });
  return c.json({ ok: true }, 201);
});
