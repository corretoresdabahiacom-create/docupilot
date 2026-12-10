/**
 * Perfis de dados pessoais (Fase 5, D14). Dado sensível (LGPD):
 * - criptografado em repouso (AES-GCM) e nunca devolvido em listagens;
 * - criar/alterar exige consentimento ativo `pii_profile`; ler, exportar e excluir seguem
 *   permitidos mesmo após revogar (direito de acesso e de eliminação);
 * - Firestore: `users/{uid}/profiles/{id}` (só o dono lê; o admin nunca lista este caminho);
 * - toda leitura, exportação, alteração e exclusão gera auditoria (só metadados, sem o conteúdo).
 */
import { Hono } from 'hono';
import {
  MAX_PROFILES_PER_USER,
  normalizeProfileFields,
  PROFILE_CONSENT_PURPOSE,
  profileConfirmSchema,
  profileInputSchema,
  type ProfileFields,
} from '@docupilot/shared';
import { decryptProfile, encryptProfile } from '../crypto/pii';
import { AppError, notFound } from '../errors';
import type { Firestore } from '../firestore/client';
import { requireFirestore } from '../firestoreDeps';
import { parseBody } from '../http';
import { auditWrite } from '../store/identity';
import { requireAuth } from '../middleware/auth';
import type { AppVariables } from '../types';
import { hasActiveConsent } from './consents';

export const profileRoutes = new Hono<{ Variables: AppVariables }>();
profileRoutes.use('*', requireAuth);

const consentRequired = () =>
  new AppError(
    'CONSENT_REQUIRED',
    403,
    'É preciso consentir com o armazenamento de dados pessoais antes de salvar um perfil.',
  );

function invalidFields(invalid: string[]) {
  return new AppError('VALIDATION_ERROR', 400, `Dados inválidos: ${invalid.join(', ')}.`);
}

const profilesPath = (uid: string) => `users/${uid}/profiles`;

async function loadOwned(fs: Firestore, userId: string, id: string) {
  const d = await fs.get(`${profilesPath(userId)}/${id}`);
  if (!d) throw notFound();
  return {
    id,
    label: d.label as string,
    encryptedPayload: d.encryptedPayload as string,
    iv: d.iv as string,
    updatedAt: d.updatedAt as number,
  };
}

/** Só metadados: nunca devolve conteúdo nem quais campos existem. */
profileRoutes.get('/', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const rows = await fs.query(profilesPath(c.get('user').id), {
    orderBy: [{ field: 'createdAt', dir: 'desc' }],
    limit: MAX_PROFILES_PER_USER + 1,
  });
  return c.json({
    profiles: rows.map((r) => ({
      id: r.id,
      label: r.data.label as string,
      createdAt: r.data.createdAt as number,
      updatedAt: r.data.updatedAt as number,
    })),
    max: MAX_PROFILES_PER_USER,
  });
});

profileRoutes.post('/', async (c) => {
  const deps = c.get('deps');
  const fs = requireFirestore(deps);
  const { config } = deps;
  const user = c.get('user');
  const input = await parseBody(c, profileInputSchema);
  const norm = normalizeProfileFields(input.fields);
  if (!norm.ok) {
    throw norm.empty
      ? new AppError('VALIDATION_ERROR', 400, 'Preencha ao menos um campo.')
      : invalidFields(norm.invalid);
  }
  if (!(await hasActiveConsent(fs, user.id, PROFILE_CONSENT_PURPOSE))) throw consentRequired();
  if ((await fs.count(profilesPath(user.id))) >= MAX_PROFILES_PER_USER) {
    throw new AppError(
      'QUOTA_EXCEEDED',
      429,
      `Limite de ${MAX_PROFILES_PER_USER} perfis atingido.`,
    );
  }
  const id = crypto.randomUUID();
  const sealed = await encryptProfile(config.piiKey, id, user.id, norm.fields);
  const now = Date.now();
  await fs.commit([
    {
      op: 'create',
      path: `${profilesPath(user.id)}/${id}`,
      data: { label: input.label, ...sealed, createdAt: now, updatedAt: now },
    },
    auditWrite(
      {
        userId: user.id,
        action: 'profile.created',
        targetType: 'personal_data_profile',
        targetId: id,
      },
      now,
    ),
  ]);
  return c.json({ id, label: input.label }, 201);
});

/** Leitura decifra e SEMPRE audita. */
profileRoutes.get('/:id', async (c) => {
  const deps = c.get('deps');
  const fs = requireFirestore(deps);
  const user = c.get('user');
  const row = await loadOwned(fs, user.id, c.req.param('id'));
  const fields = await decryptProfile<ProfileFields>(deps.config.piiKey, row.id, user.id, row);
  await fs.commit([
    auditWrite({
      userId: user.id,
      action: 'profile.read',
      targetType: 'personal_data_profile',
      targetId: row.id,
    }),
  ]);
  return c.json({ id: row.id, label: row.label, fields, updatedAt: row.updatedAt });
});

profileRoutes.put('/:id', async (c) => {
  const deps = c.get('deps');
  const fs = requireFirestore(deps);
  const user = c.get('user');
  const row = await loadOwned(fs, user.id, c.req.param('id'));
  const input = await parseBody(c, profileInputSchema);
  const norm = normalizeProfileFields(input.fields);
  if (!norm.ok) {
    throw norm.empty
      ? new AppError('VALIDATION_ERROR', 400, 'Preencha ao menos um campo.')
      : invalidFields(norm.invalid);
  }
  if (!(await hasActiveConsent(fs, user.id, PROFILE_CONSENT_PURPOSE))) throw consentRequired();
  const sealed = await encryptProfile(deps.config.piiKey, row.id, user.id, norm.fields);
  const now = Date.now();
  await fs.commit([
    {
      op: 'update',
      path: `${profilesPath(user.id)}/${row.id}`,
      data: { label: input.label, ...sealed, updatedAt: now },
    },
    auditWrite(
      {
        userId: user.id,
        action: 'profile.updated',
        targetType: 'personal_data_profile',
        targetId: row.id,
      },
      now,
    ),
  ]);
  return c.json({ id: row.id, label: input.label });
});

/** Exportação (LGPD: acesso/portabilidade): exige confirmação e é auditada. */
profileRoutes.post('/:id/export', async (c) => {
  const deps = c.get('deps');
  const fs = requireFirestore(deps);
  const user = c.get('user');
  await parseBody(c, profileConfirmSchema);
  const row = await loadOwned(fs, user.id, c.req.param('id'));
  const fields = await decryptProfile<ProfileFields>(deps.config.piiKey, row.id, user.id, row);
  await fs.commit([
    auditWrite({
      userId: user.id,
      action: 'profile.exported',
      targetType: 'personal_data_profile',
      targetId: row.id,
    }),
  ]);
  return c.json({ id: row.id, label: row.label, fields, exportedAt: Date.now() });
});

/** Exclusão do perfil (nenhum campo extraído aponta para ele: o vínculo nunca foi gravado). */
profileRoutes.delete('/:id', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const user = c.get('user');
  await parseBody(c, profileConfirmSchema);
  const row = await loadOwned(fs, user.id, c.req.param('id'));
  await fs.commit([
    { op: 'delete', path: `${profilesPath(user.id)}/${row.id}` },
    auditWrite({
      userId: user.id,
      action: 'profile.deleted',
      targetType: 'personal_data_profile',
      targetId: row.id,
    }),
  ]);
  return c.json({ deleted: true });
});
