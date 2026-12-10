import { and, asc, count, desc, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  adminFlagSchema,
  adminQuotaSchema,
  adminUserStatusSchema,
  DEFAULT_QUOTAS,
  REPORT_GRACE_HOURS,
  reportRemoveSchema,
} from '@docupilot/shared';
import { queryRows } from '../db/raw';
import {
  documentMetadata,
  documents,
  documentVersions,
  sharedLinks,
  uploads,
  workflowDefinitions,
  workflowExecutions,
  workspaces,
} from '../db/schema';
import { deleteDocumentCascade } from '../documentOps';
import { AppError, notFound } from '../errors';
import { requireFirestore } from '../firestoreDeps';
import { parseBody } from '../http';
import { requireAdmin } from '../middleware/admin';
import { loadQuotaOverrides, loadQuotas, QUOTA_PREFIX } from '../quotas';
import {
  FLAG_DEFAULTS,
  getReport,
  loadFlags,
  notificationWrites,
  ownerIds,
  toReport,
} from '../store/admin';
import { auditWrite, getUser, userPath } from '../store/identity';
import { runRetention } from '../retention';
import type { AppVariables } from '../types';

/**
 * Painel de administração (Fase 8). REGRA: só metadados. Nenhuma rota devolve conteúdo de
 * documento, texto extraído, campos extraídos, nome de arquivo ou perfis pessoais. Nomes de
 * arquivo ficam de fora de propósito: podem conter dados pessoais.
 */
export const adminRoutes = new Hono<{ Variables: AppVariables }>();
adminRoutes.use('*', requireAdmin);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const num = (v: unknown) => Number(v ?? 0);
const page = (c: { req: { query: (k: string) => string | undefined } }) => ({
  limit: Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 100),
  offset: Math.max(Number(c.req.query('offset')) || 0, 0),
});

/** Limites de referência do plano gratuito do Supabase: NÃO verificados (ver docs). */
const DB_NOMINAL_BYTES = 500 * 1024 ** 2;

// ---------- visão geral ----------

adminRoutes.get('/overview', async (c) => {
  const { db } = c.get('deps');
  const fs = requireFirestore(c.get('deps'));
  const now = Date.now();
  const quotas = await loadQuotas(fs);
  const one = async (q: Promise<{ n: unknown }[]>) => num((await q)[0]?.n);

  const [
    activeUsers,
    suspendedUsers,
    orgs,
    wss,
    docs,
    docStatus,
    storage,
    openReports,
    notifiedReports,
    stuckExecutions,
    pendingApprovals,
    stuckExtractions,
    stalePendingUploads,
    failedExecutions,
    failedExtractions,
    rejectedUploads,
    activeLinks,
    expiredLinks,
  ] = await Promise.all([
    fs.count('users', [{ field: 'status', op: '==', value: 'active' }]),
    fs.count('users', [{ field: 'status', op: '==', value: 'suspended' }]),
    fs.count('organizations'),
    fs.count('workspaces'),
    one(db.select({ n: count() }).from(documents)),
    db.select({ status: documents.status, n: count() }).from(documents).groupBy(documents.status),
    db
      .select({
        bytes: sql<number>`coalesce(sum(${workspaces.storageBytesUsed}), 0)`,
        chars: sql<number>`coalesce(sum(${workspaces.textCharsUsed}), 0)`,
      })
      .from(workspaces),
    fs.count('reports', [{ field: 'status', op: '==', value: 'open' }]),
    fs.count('reports', [{ field: 'status', op: '==', value: 'owner_notified' }]),
    one(
      db
        .select({ n: count() })
        .from(workflowExecutions)
        .where(
          and(
            eq(workflowExecutions.status, 'running'),
            lt(workflowExecutions.startedAt, now - 15 * 60_000),
          ),
        ),
    ),
    one(
      db
        .select({ n: count() })
        .from(workflowExecutions)
        .where(
          and(
            eq(workflowExecutions.status, 'awaiting_approval'),
            lt(workflowExecutions.startedAt, now - 7 * DAY),
          ),
        ),
    ),
    one(
      db
        .select({ n: count() })
        .from(documents)
        .where(and(eq(documents.status, 'needs_text'), lt(documents.createdAt, now - DAY))),
    ),
    one(
      db
        .select({ n: count() })
        .from(uploads)
        .where(and(eq(uploads.status, 'pending'), lt(uploads.createdAt, now - HOUR))),
    ),
    one(
      db
        .select({ n: count() })
        .from(workflowExecutions)
        .where(
          and(
            eq(workflowExecutions.status, 'failed'),
            gt(workflowExecutions.startedAt, now - 7 * DAY),
          ),
        ),
    ),
    one(db.select({ n: count() }).from(documents).where(eq(documents.status, 'extraction_failed'))),
    one(
      db
        .select({ n: count() })
        .from(uploads)
        .where(and(eq(uploads.status, 'rejected'), gt(uploads.createdAt, now - 7 * DAY))),
    ),
    one(
      db
        .select({ n: count() })
        .from(sharedLinks)
        .where(and(isNull(sharedLinks.revokedAt), gt(sharedLinks.expiresAt, now))),
    ),
    one(db.select({ n: count() }).from(sharedLinks).where(lt(sharedLinks.expiresAt, now))),
  ]);

  let dbBytes: number | null;
  try {
    const r = await queryRows<{ size: string | number }>(
      db,
      sql`select pg_database_size(current_database()) as size`,
    );
    dbBytes = r[0] ? Number(r[0].size) : null;
  } catch {
    dbBytes = null;
  }

  return c.json({
    generatedAt: now,
    totals: {
      activeUsers,
      suspendedUsers,
      organizations: orgs,
      workspaces: wss,
      documents: docs,
      documentsByStatus: Object.fromEntries(docStatus.map((r) => [r.status, num(r.n)])),
    },
    consumption: {
      storageBytes: num(storage[0]?.bytes),
      storageGlobalQuotaBytes: quotas.storageBytesGlobal,
      textChars: num(storage[0]?.chars),
      database: {
        bytes: dbBytes,
        // Referência NÃO verificada; confira o limite atual no painel do Supabase.
        nominalLimitBytes: DB_NOMINAL_BYTES,
        nominalVerified: false,
      },
      // O app não mede o consumo de Workers (requisições/CPU) nem de R2/Supabase Storage na
      // fonte: confira nos painéis da Cloudflare e do Supabase. Nada é inventado aqui.
      workers: { measured: false },
      objectStorage: { measured: false, appTrackedBytes: num(storage[0]?.bytes) },
    },
    jobs: {
      stuckExecutions,
      pendingApprovalsOver7d: pendingApprovals,
      stuckExtractions,
      stalePendingUploads,
    },
    failures: {
      failedExecutions7d: failedExecutions,
      extractionFailedDocuments: failedExtractions,
      rejectedUploads7d: rejectedUploads,
    },
    reports: { open: openReports, ownerNotified: notifiedReports },
    shares: {
      // O compartilhamento por link ainda não tem rotas; as contagens vêm da tabela e valem 0.
      featureImplemented: false,
      activeLinks,
      expiredLinks,
    },
  });
});

// ---------- usuários, organizações, workspaces, documentos ----------

adminRoutes.get('/users', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { limit, offset } = page(c);
  const q = c.req.query('q')?.trim().toLowerCase();
  // Firestore não tem busca por trecho: a busca é por PREFIXO do e-mail (já guardado em minúsculas).
  const rows = await fs.query('users', {
    ...(q
      ? {
          where: [
            { field: 'email', op: '>=' as const, value: q },
            { field: 'email', op: '<' as const, value: `${q}\uf8ff` },
          ],
          orderBy: [{ field: 'email' }],
        }
      : { orderBy: [{ field: 'createdAt', dir: 'desc' as const }] }),
    limit,
    offset,
  });
  const counts = await Promise.all(rows.map((r) => fs.count(`users/${r.id}/memberships`)));
  return c.json({
    users: rows.map((r, i) => ({
      id: r.id,
      email: r.data.email as string,
      status: r.data.status as string,
      isPlatformAdmin: r.data.isPlatformAdmin === true,
      createdAt: r.data.createdAt as number,
      workspaces: counts[i],
    })),
  });
});

adminRoutes.patch('/users/:userId', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const me = c.get('user');
  const userId = c.req.param('userId');
  const input = await parseBody(c, adminUserStatusSchema);
  const target = await getUser(fs, userId);
  if (!target) throw notFound();
  if (target.id === me.id || target.isPlatformAdmin) {
    throw new AppError('FORBIDDEN', 403, 'Não é possível suspender administradores da plataforma.');
  }
  await fs.commit([
    { op: 'update', path: userPath(userId), data: { status: input.status, updatedAt: Date.now() } },
    auditWrite({
      userId: me.id,
      action: input.status === 'suspended' ? 'admin.user_suspended' : 'admin.user_reactivated',
      targetType: 'user',
      targetId: userId,
    }),
  ]);
  return c.json({ ok: true });
});

adminRoutes.get('/organizations', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { limit, offset } = page(c);
  const rows = await fs.query('organizations', {
    orderBy: [{ field: 'createdAt', dir: 'desc' }],
    limit,
    offset,
  });
  const counts = await Promise.all(
    rows.map((r) => fs.count('workspaces', [{ field: 'organizationId', op: '==', value: r.id }])),
  );
  return c.json({
    organizations: rows.map((r, i) => ({
      id: r.id,
      kind: r.data.kind as string,
      createdAt: r.data.createdAt as number,
      workspaces: counts[i],
    })),
  });
});

/**
 * Workspaces: a lista e os membros vêm do Firestore; os contadores de documentos/armazenamento
 * ainda vivem no Postgres até a fatia de documentos migrar (D19), então são sobrepostos aqui.
 */
adminRoutes.get('/workspaces', async (c) => {
  const { db } = c.get('deps');
  const fs = requireFirestore(c.get('deps'));
  const { limit, offset } = page(c);
  const rows = await fs.query('workspaces', {
    orderBy: [{ field: 'createdAt', dir: 'desc' }],
    limit,
    offset,
  });
  const legacy = rows.length
    ? await db
        .select({
          id: workspaces.id,
          documentCount: workspaces.documentCount,
          storageBytesUsed: workspaces.storageBytesUsed,
        })
        .from(workspaces)
        .where(
          inArray(
            workspaces.id,
            rows.map((r) => r.id),
          ),
        )
    : [];
  const byId = new Map(legacy.map((w) => [w.id, w]));
  const members = await Promise.all(rows.map((r) => fs.count(`workspaces/${r.id}/members`)));
  return c.json({
    workspaces: rows.map((r, i) => ({
      id: r.id,
      organizationId: r.data.organizationId as string,
      isPersonal: r.data.isPersonal === true,
      documentCount: byId.get(r.id)?.documentCount ?? 0,
      storageBytesUsed: byId.get(r.id)?.storageBytesUsed ?? 0,
      createdAt: r.data.createdAt as number,
      members: members[i],
    })),
  });
});

/** Documentos: SOMENTE metadados técnicos (sem nome, sem texto, sem campos). */
adminRoutes.get('/documents', async (c) => {
  const { db } = c.get('deps');
  const { limit, offset } = page(c);
  const status = c.req.query('status');
  const rows = await db
    .select({
      id: documents.id,
      workspaceId: documents.workspaceId,
      mime: documents.mime,
      status: documents.status,
      createdAt: documents.createdAt,
      sizeBytes: documentVersions.sizeBytes,
      pageCount: documentMetadata.pageCount,
    })
    .from(documents)
    .leftJoin(documentVersions, eq(documentVersions.id, documents.currentVersionId))
    .leftJoin(documentMetadata, eq(documentMetadata.documentId, documents.id))
    .where(status ? eq(documents.status, status) : undefined)
    .orderBy(desc(documents.createdAt))
    .limit(limit)
    .offset(offset);
  return c.json({ documents: rows });
});

// ---------- jobs, falhas e compartilhamentos ----------

adminRoutes.get('/jobs', async (c) => {
  const { db } = c.get('deps');
  const now = Date.now();
  const executions = await db
    .select({
      id: workflowExecutions.id,
      status: workflowExecutions.status,
      startedAt: workflowExecutions.startedAt,
      workspaceId: workflowDefinitions.workspaceId,
    })
    .from(workflowExecutions)
    .innerJoin(workflowDefinitions, eq(workflowDefinitions.id, workflowExecutions.workflowId))
    .where(
      sql`(${workflowExecutions.status} = 'running' and ${workflowExecutions.startedAt} < ${now - 15 * 60_000})
        or (${workflowExecutions.status} = 'awaiting_approval' and ${workflowExecutions.startedAt} < ${now - 7 * DAY})`,
    )
    .orderBy(asc(workflowExecutions.startedAt))
    .limit(50);
  const extractions = await db
    .select({
      id: documents.id,
      workspaceId: documents.workspaceId,
      createdAt: documents.createdAt,
    })
    .from(documents)
    .where(and(eq(documents.status, 'needs_text'), lt(documents.createdAt, now - DAY)))
    .orderBy(asc(documents.createdAt))
    .limit(50);
  return c.json({ executions, extractions });
});

adminRoutes.get('/failures', async (c) => {
  const { db } = c.get('deps');
  const since = Date.now() - 7 * DAY;
  const executions = await db
    .select({
      id: workflowExecutions.id,
      startedAt: workflowExecutions.startedAt,
      workspaceId: workflowDefinitions.workspaceId,
    })
    .from(workflowExecutions)
    .innerJoin(workflowDefinitions, eq(workflowDefinitions.id, workflowExecutions.workflowId))
    .where(and(eq(workflowExecutions.status, 'failed'), gt(workflowExecutions.startedAt, since)))
    .orderBy(desc(workflowExecutions.startedAt))
    .limit(50);
  const extractions = await db
    .select({
      id: documents.id,
      workspaceId: documents.workspaceId,
      createdAt: documents.createdAt,
    })
    .from(documents)
    .where(eq(documents.status, 'extraction_failed'))
    .orderBy(desc(documents.createdAt))
    .limit(50);
  return c.json({ executions, extractions });
});

adminRoutes.get('/shares', async (c) => {
  const { db } = c.get('deps');
  const rows = await db
    .select({
      id: sharedLinks.id,
      workspaceId: sharedLinks.workspaceId,
      expiresAt: sharedLinks.expiresAt,
      revokedAt: sharedLinks.revokedAt,
      createdAt: sharedLinks.createdAt,
    })
    .from(sharedLinks)
    .orderBy(desc(sharedLinks.createdAt))
    .limit(50);
  return c.json({ featureImplemented: false, links: rows });
});

// ---------- denúncias e moderação ----------

adminRoutes.get('/reports', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { limit, offset } = page(c);
  const status = c.req.query('status');
  const rows = await fs.query('reports', {
    ...(status ? { where: [{ field: 'status', op: '==' as const, value: status }] } : {}),
    orderBy: [{ field: 'createdAt', dir: 'desc' }],
    limit,
    offset,
  });
  return c.json({
    reports: rows.map((r) => toReport(r.id, r.data)),
    graceHours: REPORT_GRACE_HOURS,
  });
});

async function loadReport(c: {
  get: (k: 'deps') => AppVariables['deps'];
  req: { param: (k: string) => string };
}) {
  const r = await getReport(requireFirestore(c.get('deps')), c.req.param('reportId'));
  if (!r) throw notFound();
  if (r.status === 'dismissed' || r.status === 'removed') {
    throw new AppError('CONFLICT', 409, 'Denúncia já resolvida.');
  }
  return r;
}

/** O documento ainda vive no Postgres (fatia de documentos não migrada). */
async function reportedDocument(db: AppVariables['deps']['db'], ref: string) {
  return (
    await db
      .select({ id: documents.id, workspaceId: documents.workspaceId })
      .from(documents)
      .where(eq(documents.id, ref))
      .limit(1)
  )[0];
}

adminRoutes.post('/reports/:reportId/notify-owner', async (c) => {
  const { db } = c.get('deps');
  const fs = requireFirestore(c.get('deps'));
  const me = c.get('user');
  const report = await loadReport(c);
  if (report.targetType !== 'document') {
    throw new AppError('CONFLICT', 409, 'Só denúncias de documento têm proprietário a avisar.');
  }
  const doc = await reportedDocument(db, report.targetRef);
  if (!doc) throw new AppError('NOT_FOUND', 404, 'O documento denunciado não existe mais.');
  const now = Date.now();
  const owners = await ownerIds(fs, doc.workspaceId);
  // Aviso, mudança de estado e auditoria saem juntos: ou tudo, ou nada.
  await fs.commit([
    ...notificationWrites(
      owners,
      'report_notice',
      {
        reportId: report.id,
        documentId: doc.id,
        reason: report.reason.slice(0, 300),
        graceHours: REPORT_GRACE_HOURS,
      },
      now,
    ),
    {
      op: 'update',
      path: `reports/${report.id}`,
      data: {
        status: 'owner_notified',
        ownerNotifiedAt: now,
        removalAfter: now + REPORT_GRACE_HOURS * HOUR,
      },
    },
    auditWrite(
      {
        userId: me.id,
        workspaceId: doc.workspaceId,
        action: 'admin.report_owner_notified',
        targetType: 'report',
        targetId: report.id,
        meta: { notified: owners.length },
      },
      now,
    ),
  ]);
  return c.json({
    ok: true,
    notified: owners.length,
    removalAfter: now + REPORT_GRACE_HOURS * HOUR,
  });
});

adminRoutes.post('/reports/:reportId/dismiss', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const me = c.get('user');
  const report = await loadReport(c);
  await fs.commit([
    {
      op: 'update',
      path: `reports/${report.id}`,
      data: {
        status: 'dismissed',
        resolution: 'dismissed',
        resolvedBy: me.id,
        resolvedAt: Date.now(),
      },
    },
    auditWrite({
      userId: me.id,
      action: 'admin.report_dismissed',
      targetType: 'report',
      targetId: report.id,
    }),
  ]);
  return c.json({ ok: true });
});

/**
 * Remoção do conteúdo denunciado. Regra do briefing: o proprietário é avisado ANTES, salvo
 * urgência. Sem urgência: só depois do aviso e do prazo. Com urgência: motivo obrigatório,
 * auditoria e aviso posterior ao proprietário.
 */
adminRoutes.post('/reports/:reportId/remove', async (c) => {
  const { db, storage } = c.get('deps');
  const fs = requireFirestore(c.get('deps'));
  const me = c.get('user');
  const input = await parseBody(c, reportRemoveSchema);
  const report = await loadReport(c);
  if (report.targetType !== 'document') {
    throw new AppError('CONFLICT', 409, 'Só é possível remover documentos por aqui.');
  }
  const now = Date.now();
  if (!input.urgent) {
    if (report.status !== 'owner_notified' || !report.removalAfter) {
      throw new AppError(
        'CONFLICT',
        409,
        'Avise o proprietário antes de remover (ou marque urgência).',
      );
    }
    if (now < report.removalAfter) {
      throw new AppError(
        'CONFLICT',
        409,
        'O prazo de resposta do proprietário ainda não terminou.',
      );
    }
  }
  const doc = await reportedDocument(db, report.targetRef);
  if (!doc) throw new AppError('NOT_FOUND', 404, 'O documento denunciado não existe mais.');

  await deleteDocumentCascade(db, storage, doc, {
    userId: me.id,
    action: 'admin.document_removed',
    meta: { reportId: report.id, urgent: input.urgent },
  });
  const owners = await ownerIds(fs, doc.workspaceId);
  await fs.commit([
    {
      op: 'update',
      path: `reports/${report.id}`,
      data: {
        status: 'removed',
        resolution: input.urgent ? 'removed_urgent' : 'removed',
        resolvedBy: me.id,
        resolvedAt: now,
      },
    },
    auditWrite(
      {
        userId: me.id,
        workspaceId: doc.workspaceId,
        action: input.urgent ? 'admin.report_removed_urgent' : 'admin.report_removed',
        targetType: 'report',
        targetId: report.id,
        meta: input.urgent ? { urgentReason: input.urgentReason ?? '' } : {},
      },
      now,
    ),
    ...notificationWrites(
      owners,
      'report_removed',
      { reportId: report.id, urgent: input.urgent ? 1 : 0 },
      now,
    ),
  ]);
  return c.json({ ok: true });
});

// ---------- feature flags e quotas ----------

adminRoutes.get('/flags', async (c) => {
  const flags = await loadFlags(requireFirestore(c.get('deps')));
  return c.json({
    flags: Object.keys(flags)
      .sort()
      .map((key) => ({ key, enabled: flags[key] })),
  });
});

/**
 * Nenhuma flag pode ser LIGADA: monetização e IA externa não têm implementação (R4/R7/R8); ligar
 * a flag faria o painel prometer algo que não existe. Desligar é sempre permitido.
 */
adminRoutes.put('/flags/:key', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const key = c.req.param('key');
  const input = await parseBody(c, adminFlagSchema);
  if (!(key in FLAG_DEFAULTS)) throw notFound();
  if (input.enabled) {
    throw new AppError(
      'CONFLICT',
      409,
      'Recurso não implementado nesta versão: não pode ser ligado.',
    );
  }
  await fs.commit([
    { op: 'set', path: `flags/${key}`, data: { enabled: false, updatedAt: Date.now() } },
    auditWrite({
      userId: c.get('user').id,
      action: 'admin.flag_disabled',
      targetType: 'flag',
      targetId: key,
    }),
  ]);
  return c.json({ key, enabled: false });
});

const QUOTA_NAMES = Object.keys(DEFAULT_QUOTAS);

adminRoutes.get('/quotas', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const overrides = await loadQuotaOverrides(fs);
  return c.json({
    defaults: DEFAULT_QUOTAS,
    overrides,
    effective: { ...DEFAULT_QUOTAS, ...overrides },
  });
});

adminRoutes.put('/quotas/:name', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const name = c.req.param('name');
  if (!QUOTA_NAMES.includes(name)) throw notFound();
  const input = await parseBody(c, adminQuotaSchema);
  await fs.commit([
    {
      op: 'set',
      path: `settings/${QUOTA_PREFIX}${name}`,
      data: { value: input.value, updatedAt: Date.now() },
    },
    auditWrite({
      userId: c.get('user').id,
      action: 'admin.quota_set',
      targetType: 'quota',
      targetId: name,
      meta: { value: input.value },
    }),
  ]);
  return c.json({ name, value: input.value });
});

adminRoutes.delete('/quotas/:name', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const name = c.req.param('name');
  if (!QUOTA_NAMES.includes(name)) throw notFound();
  await fs.commit([
    { op: 'delete', path: `settings/${QUOTA_PREFIX}${name}` },
    auditWrite({
      userId: c.get('user').id,
      action: 'admin.quota_reset',
      targetType: 'quota',
      targetId: name,
    }),
  ]);
  return c.json({ name, reset: true });
});

// ---------- retenção ----------

adminRoutes.post('/maintenance/retention', async (c) => {
  const { db } = c.get('deps');
  const fs = requireFirestore(c.get('deps'));
  const result = await runRetention(fs, Date.now(), db);
  await fs.commit([
    auditWrite({
      userId: c.get('user').id,
      action: 'admin.retention_run',
      meta: result as unknown as Record<string, number>,
    }),
  ]);
  return c.json({ result });
});
