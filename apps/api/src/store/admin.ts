/**
 * Fatia "administração" no Firestore: denúncias, flags, quotas (em quotas.ts), notificações
 * in-app e retenção.
 *
 *  - reports/{id}                       → denúncia (só metadados + motivo digitado por quem denunciou)
 *  - flags/{key}                        → { enabled, updatedAt }; padrões no código (FLAG_DEFAULTS)
 *  - settings/quota.<nome>              → ver quotas.ts
 *  - users/{uid}/notifications/{id}     → { kind, body, readAt, createdAt }
 */
import type { Doc, Firestore, Write } from '../firestore/client';

export const FLAG_DEFAULTS: Record<string, boolean> = {
  monetization_enabled: false,
  ai_external_enabled: false,
};

export async function loadFlags(fs: Firestore): Promise<Record<string, boolean>> {
  const flags = { ...FLAG_DEFAULTS };
  for (const row of await fs.query('flags')) {
    if (row.id in FLAG_DEFAULTS) flags[row.id] = row.data.enabled === true;
  }
  return flags;
}

export interface ReportRecord {
  id: string;
  targetType: string;
  targetRef: string;
  reason: string;
  status: string;
  createdAt: number;
  ownerNotifiedAt: number | null;
  removalAfter: number | null;
  resolution: string | null;
  resolvedBy: string | null;
  resolvedAt: number | null;
}

const n = (v: unknown) => (typeof v === 'number' ? v : null);
const s = (v: unknown) => (typeof v === 'string' ? v : null);

export function toReport(id: string, d: Doc): ReportRecord {
  return {
    id,
    targetType: d.targetType as string,
    targetRef: d.targetRef as string,
    reason: d.reason as string,
    status: d.status as string,
    createdAt: d.createdAt as number,
    ownerNotifiedAt: n(d.ownerNotifiedAt),
    removalAfter: n(d.removalAfter),
    resolution: s(d.resolution),
    resolvedBy: s(d.resolvedBy),
    resolvedAt: n(d.resolvedAt),
  };
}

export async function getReport(fs: Firestore, id: string): Promise<ReportRecord | null> {
  const d = await fs.get(`reports/${id}`);
  return d ? toReport(id, d) : null;
}

/** Notificação in-app para vários usuários (escritas para entrar num lote atômico). */
export function notificationWrites(
  userIds: string[],
  kind: string,
  data: Record<string, string | number>,
  now = Date.now(),
): Write[] {
  return [...new Set(userIds)].map((userId) => ({
    op: 'create' as const,
    path: `users/${userId}/notifications/${crypto.randomUUID()}`,
    data: { kind, body: JSON.stringify(data), readAt: null, createdAt: now },
  }));
}

/** Proprietários e administradores do workspace (destinatários dos avisos de moderação). */
export async function ownerIds(fs: Firestore, workspaceId: string): Promise<string[]> {
  const rows = await fs.query(`workspaces/${workspaceId}/members`, {
    where: [{ field: 'role', op: 'in', value: ['owner', 'admin'] }],
  });
  return rows.map((r) => r.id);
}
