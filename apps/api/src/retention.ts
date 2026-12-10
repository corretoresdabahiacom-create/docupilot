import { and, lt } from 'drizzle-orm';
import { auditLogs as legacyAuditLogs, sharedLinks } from './db/schema';
import type { Firestore, Query, Write } from './firestore/client';
import type { Db } from './types';

const DAY = 86_400_000;

/** Retenção do briefing (§17): auditoria 180 d; links expirados +30 d; sessões; denúncias 180 d. */
export const RETENTION = {
  auditLogsDays: 180,
  expiredLinksDays: 30,
  resolvedReportsDays: 180,
  usedInvitesDays: 30,
  rateLimitDays: 1,
} as const;

export interface RetentionResult {
  auditLogs: number;
  sessions: number;
  sharedLinks: number;
  reports: number;
  invites: number;
  rateLimitCounters: number;
}

/** Por execução: no máximo BATCH × ROUNDS documentos por coleção (o resto sai na próxima). */
const BATCH = 400;
const ROUNDS = 10;

/** Apaga, em lotes atômicos, tudo o que a consulta devolve. Devolve quantos foram apagados. */
async function purge(
  fs: Firestore,
  collection: string,
  q: Query,
  extra?: (row: { id: string; path: string }) => Promise<Write[]>,
): Promise<number> {
  let total = 0;
  for (let round = 0; round < ROUNDS; round++) {
    const rows = await fs.query(collection, { ...q, limit: BATCH });
    if (rows.length === 0) break;
    const writes: Write[] = [];
    for (const r of rows) {
      writes.push({ op: 'delete', path: r.path });
      if (extra) writes.push(...(await extra(r)));
    }
    // Lotes do Firestore têm no máximo 500 escritas.
    for (let i = 0; i < writes.length; i += 500) await fs.commit(writes.slice(i, i + 500));
    total += rows.length;
    if (rows.length < BATCH) break;
  }
  return total;
}

/**
 * Retenção no Firestore. `legacyDb` (opcional) cobre o que ainda vive no Postgres durante a
 * migração da Fase 9 (links compartilhados e a auditoria antiga); sai quando o Postgres sair.
 */
export async function runRetention(
  fs: Firestore,
  now = Date.now(),
  legacyDb: Db | null = null,
): Promise<RetentionResult> {
  const before = (days: number) => now - days * DAY;
  const lt_ = (field: string, value: number): Query => ({
    where: [{ field, op: '<', value }],
  });

  let legacyAudit = 0;
  let legacyLinks = 0;
  if (legacyDb) {
    legacyAudit = (
      await legacyDb
        .delete(legacyAuditLogs)
        .where(lt(legacyAuditLogs.createdAt, before(RETENTION.auditLogsDays)))
        .returning({ id: legacyAuditLogs.id })
    ).length;
    legacyLinks = (
      await legacyDb
        .delete(sharedLinks)
        .where(and(lt(sharedLinks.expiresAt, before(RETENTION.expiredLinksDays))))
        .returning({ id: sharedLinks.id })
    ).length;
  }

  // Convite apagado leva junto o índice de busca pelo hash do token.
  const dropTokens = async (r: { id: string }): Promise<Write[]> =>
    (await fs.query('inviteTokens', { where: [{ field: 'inviteId', op: '==', value: r.id }] })).map(
      (t) => ({ op: 'delete' as const, path: `inviteTokens/${t.id}` }),
    );
  const inviteCutoff = before(RETENTION.usedInvitesDays);

  return {
    auditLogs:
      (await purge(fs, 'auditLogs', lt_('createdAt', before(RETENTION.auditLogsDays)))) +
      legacyAudit,
    sessions: await purge(fs, 'sessions', lt_('expiresAt', now)),
    sharedLinks: legacyLinks,
    reports: await purge(fs, 'reports', lt_('resolvedAt', before(RETENTION.resolvedReportsDays))),
    invites:
      (await purge(fs, 'invites', { ...lt_('usedAt', inviteCutoff), group: true }, dropTokens)) +
      (await purge(fs, 'invites', { ...lt_('expiresAt', inviteCutoff), group: true }, dropTokens)),
    rateLimitCounters: await purge(
      fs,
      'rateLimits',
      lt_('windowStart', before(RETENTION.rateLimitDays)),
    ),
  };
}
