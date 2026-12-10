import { Hono } from 'hono';
import {
  adminFlagSchema,
  adminQuotaSchema,
  adminUserStatusSchema,
  DEFAULT_QUOTAS,
  REPORT_GRACE_HOURS,
  reportRemoveSchema,
} from '@docupilot/shared';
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

/** Referência do plano gratuito (Spark) do Firestore: NÃO verificada (ver docs). */
const DB_NOMINAL_BYTES = 1024 ** 3;

/** `workspaces/{ws}/...` → ws (consultas em grupo devolvem só o caminho completo). */
const wsOf = (path: string) => path.split('/')[1] ?? '';
const DOC_STATUSES = ['needs_text', 'extracted', 'extraction_failed'] as const;

// ---------- visão geral ----------

adminRoutes.get('/overview', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const now = Date.now();
  const quotas = await loadQuotas(fs);
  const grp = (coll: string, where: NonNullable<Parameters<typeof fs.count>[1]>) =>
    fs.count(coll, where, true);

  const [
    activeUsers,
    suspendedUsers,
    orgs,
    wss,
    docs,
    statusCounts,
    storageBytes,
    textChars,
    openReports,
    notifiedReports,
    stuckExecutions,
    pendingApprovals,
    stuckExtractions,
    stalePendingUploads,
    failedExecutions,
    failedExtractions,
    rejectedUploads,
  ] = await Promise.all([
    fs.count('users', [{ field: 'status', op: '==', value: 'active' }]),
    fs.count('users', [{ field: 'status', op: '==', value: 'suspended' }]),
    fs.count('organizations'),
    fs.count('workspaces'),
    fs.count('documents', undefined, true),
    Promise.all(
      DOC_STATUSES.map((st) => grp('documents', [{ field: 'status', op: '==', value: st }])),
    ),
    fs.sum('workspaces', 'storageBytesUsed'),
    fs.sum('workspaces', 'textCharsUsed'),
    fs.count('reports', [{ field: 'status', op: '==', value: 'open' }]),
    fs.count('reports', [{ field: 'status', op: '==', value: 'owner_notified' }]),
    grp('workflowExecutions', [
      { field: 'status', op: '==', value: 'running' },
      { field: 'startedAt', op: '<', value: now - 15 * 60_000 },
    ]),
    grp('workflowExecutions', [
      { field: 'status', op: '==', value: 'awaiting_approval' },
      { field: 'startedAt', op: '<', value: now - 7 * DAY },
    ]),
    grp('documents', [
      { field: 'status', op: '==', value: 'needs_text' },
      { field: 'createdAt', op: '<', value: now - DAY },
    ]),
    grp('uploads', [
      { field: 'status', op: '==', value: 'pending' },
      { field: 'createdAt', op: '<', value: now - HOUR },
    ]),
    grp('workflowExecutions', [
      { field: 'status', op: '==', value: 'failed' },
      { field: 'startedAt', op: '>', value: now - 7 * DAY },
    ]),
    grp('documents', [{ field: 'status', op: '==', value: 'extraction_failed' }]),
    grp('uploads', [
      { field: 'status', op: '==', value: 'rejected' },
      { field: 'createdAt', op: '>', value: now - 7 * DAY },
    ]),
  ]);
  const dbBytes: number | null = null; // o Firestore não expõe o tamanho do banco pela API
  const storage = [{ bytes: storageBytes, chars: textChars }];
  const docStatus = DOC_STATUSES.map((status, i) => ({ status, n: statusCounts[i] }));
  const activeLinks = 0;
  const expiredLinks = 0;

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
        // O Firestore não informa o tamanho; referência NÃO verificada (confira no console Firebase).
        nominalLimitBytes: DB_NOMINAL_BYTES,
        nominalVerified: false,
      },
      // O app não mede o consumo de Workers (requisições/CPU), de leituras/escritas do Firestore nem
      // de R2/Supabase Storage na fonte: confira nos painéis da Cloudflare, do Firebase e do Supabase. Nada é inventado aqui.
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

/** Workspaces: lista, membros e contadores (incrementos atômicos no próprio documento). */
adminRoutes.get('/workspaces', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { limit, offset } = page(c);
  const rows = await fs.query('workspaces', {
    orderBy: [{ field: 'createdAt', dir: 'desc' }],
    limit,
    offset,
  });
  const members = await Promise.all(rows.map((r) => fs.count(`workspaces/${r.id}/members`)));
  return c.json({
    workspaces: rows.map((r, i) => ({
      id: r.id,
      organizationId: r.data.organizationId as string,
      isPersonal: r.data.isPersonal === true,
      documentCount: (r.data.documentCount as number | undefined) ?? 0,
      storageBytesUsed: (r.data.storageBytesUsed as number | undefined) ?? 0,
      createdAt: r.data.createdAt as number,
      members: members[i],
    })),
  });
});

/** Documentos: SOMENTE metadados técnicos (sem nome, sem texto, sem campos). */
adminRoutes.get('/documents', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { limit, offset } = page(c);
  const status = c.req.query('status');
  const rows = await fs.query('documents', {
    group: true,
    ...(status ? { where: [{ field: 'status', op: '==' as const, value: status }] } : {}),
    orderBy: [{ field: 'createdAt', dir: 'desc' }],
    limit,
    offset,
  });
  return c.json({
    documents: rows.map((r) => ({
      id: r.id,
      workspaceId: wsOf(r.path),
      mime: r.data.mime as string,
      status: r.data.status as string,
      createdAt: r.data.createdAt as number,
      sizeBytes: (r.data.sizeBytes as number | undefined) ?? null,
      pageCount: (r.data.metadata as { pageCount?: number | null } | null)?.pageCount ?? null,
    })),
  });
});

// ---------- jobs, falhas e compartilhamentos ----------

adminRoutes.get('/jobs', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const now = Date.now();
  const execs = async (status: string, before: number) =>
    (
      await fs.query('workflowExecutions', {
        group: true,
        where: [
          { field: 'status', op: '==', value: status },
          { field: 'startedAt', op: '<', value: before },
        ],
        orderBy: [{ field: 'startedAt', dir: 'asc' }],
        limit: 50,
      })
    ).map((r) => ({
      id: r.id,
      status: r.data.status as string,
      startedAt: r.data.startedAt as number,
      workspaceId: wsOf(r.path),
    }));
  const executions = [
    ...(await execs('running', now - 15 * 60_000)),
    ...(await execs('awaiting_approval', now - 7 * DAY)),
  ]
    .sort((a, b) => a.startedAt - b.startedAt)
    .slice(0, 50);
  const extractions = (
    await fs.query('documents', {
      group: true,
      where: [
        { field: 'status', op: '==', value: 'needs_text' },
        { field: 'createdAt', op: '<', value: now - DAY },
      ],
      orderBy: [{ field: 'createdAt', dir: 'asc' }],
      limit: 50,
    })
  ).map((r) => ({ id: r.id, workspaceId: wsOf(r.path), createdAt: r.data.createdAt as number }));
  return c.json({ executions, extractions });
});

adminRoutes.get('/failures', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const since = Date.now() - 7 * DAY;
  const executions = (
    await fs.query('workflowExecutions', {
      group: true,
      where: [
        { field: 'status', op: '==', value: 'failed' },
        { field: 'startedAt', op: '>', value: since },
      ],
      orderBy: [{ field: 'startedAt', dir: 'desc' }],
      limit: 50,
    })
  ).map((r) => ({ id: r.id, startedAt: r.data.startedAt as number, workspaceId: wsOf(r.path) }));
  const extractions = (
    await fs.query('documents', {
      group: true,
      where: [{ field: 'status', op: '==', value: 'extraction_failed' }],
      orderBy: [{ field: 'createdAt', dir: 'desc' }],
      limit: 50,
    })
  ).map((r) => ({ id: r.id, workspaceId: wsOf(r.path), createdAt: r.data.createdAt as number }));
  return c.json({ executions, extractions });
});

/** O compartilhamento por link ainda não existe (nenhuma rota, nenhum dado): sempre vazio. */
adminRoutes.get('/shares', (c) => c.json({ featureImplemented: false, links: [] }));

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

/** Procura o documento por id em todos os workspaces (consulta em grupo no campo `docId`). */
async function reportedDocument(fs: ReturnType<typeof requireFirestore>, ref: string) {
  const hit = (
    await fs.query('documents', {
      group: true,
      where: [{ field: 'docId', op: '==', value: ref }],
      limit: 1,
    })
  )[0];
  return hit ? { id: hit.id, workspaceId: wsOf(hit.path) } : undefined;
}

adminRoutes.post('/reports/:reportId/notify-owner', async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const me = c.get('user');
  const report = await loadReport(c);
  if (report.targetType !== 'document') {
    throw new AppError('CONFLICT', 409, 'Só denúncias de documento têm proprietário a avisar.');
  }
  const doc = await reportedDocument(fs, report.targetRef);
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
  const { storage } = c.get('deps');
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
  const doc = await reportedDocument(fs, report.targetRef);
  if (!doc) throw new AppError('NOT_FOUND', 404, 'O documento denunciado não existe mais.');

  await deleteDocumentCascade(fs, storage, doc, {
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
  const fs = requireFirestore(c.get('deps'));
  const result = await runRetention(fs, Date.now());
  await fs.commit([
    auditWrite({
      userId: c.get('user').id,
      action: 'admin.retention_run',
      meta: result as unknown as Record<string, number>,
    }),
  ]);
  return c.json({ result });
});
