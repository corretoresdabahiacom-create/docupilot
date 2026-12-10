import { DEFAULT_QUOTAS, type Quotas } from '@docupilot/shared';
import type { Firestore } from './firestore/client';

/** Coleção das sobrescritas de quota: `settings/quota.<nome>` → { value, updatedAt }. */
export const QUOTA_PREFIX = 'quota.';

/** Sobrescritas válidas gravadas pelo admin (nome → valor). Valores inválidos são ignorados. */
export async function loadQuotaOverrides(fs: Firestore | null): Promise<Partial<Quotas>> {
  const out: Partial<Quotas> = {};
  if (!fs) return out;
  for (const row of await fs.query('settings')) {
    if (!row.id.startsWith(QUOTA_PREFIX)) continue;
    const name = row.id.slice(QUOTA_PREFIX.length) as keyof Quotas;
    const value = Number(row.data.value);
    if (name in DEFAULT_QUOTAS && Number.isFinite(value) && value >= 0) out[name] = value;
  }
  return out;
}

/** Quotas efetivas: padrão do código + sobrescritas do admin. Sem Firestore: só o padrão. */
export async function loadQuotas(fs: Firestore | null): Promise<Quotas> {
  return { ...DEFAULT_QUOTAS, ...(await loadQuotaOverrides(fs)) };
}
