/**
 * Workflows lineares (Fase 6, D15). A execução roda aqui, passo a passo, e é gravada em
 * `workspaces/{ws}/workflowExecutions/{id}.stepLog` (JSON com os passos "congelados", entradas,
 * contexto enquanto pausada e o log de cada passo). A aprovação pausa a execução; quem decide é
 * outra rota. Definições em `workspaces/{ws}/workflows/{id}` (passos como JSON).
 */
import { Hono } from 'hono';
import { z } from 'zod';
import {
  can,
  isRole,
  MAX_WORKFLOWS_PER_WORKSPACE,
  requiredInputs,
  runWorkflow,
  stepSchema,
  validateStepOrder,
  workflowInputSchema,
  type ExecutionStatus,
  type StepLogEntry,
  type WorkflowStep,
} from '@docupilot/shared';
import { assertFolderAccess } from '../access';
import type { Firestore } from '../firestore/client';
import { requireFirestore } from '../firestoreDeps';
import { notificationWrites } from '../store/admin';
import { getDocument } from '../store/documents';
import { auditWrite } from '../store/identity';
import { AppError, forbidden, notFound } from '../errors';
import { parseBody } from '../http';
import { requireAuth } from '../middleware/auth';
import { requireWorkspacePermission } from '../middleware/workspace';
import type { AppVariables } from '../types';
import { makeExecutor, type Inputs } from '../workflows/executors';

export const workflowRoutes = new Hono<{ Variables: AppVariables }>();
workflowRoutes.use('*', requireAuth);

/** Limites do motor; testes podem reduzi-los pelo `deps.config.workflowLimits`. */
type Limits = { stepTimeoutMs?: number; totalTimeoutMs?: number; maxRetries?: number };

interface State {
  v: 1;
  steps: WorkflowStep[];
  inputs: Inputs;
  startedBy: string;
  ctx: Record<string, unknown> | null;
  entries: StepLogEntry[];
  nextIndex: number;
  usedMs: number;
}

// ---------- definições ----------

function checkDefinition(raw: unknown) {
  const parsed = workflowInputSchema.safeParse(raw);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(corpo)'))];
    throw new AppError('VALIDATION_ERROR', 400, `Dados inválidos: ${fields.join(', ')}.`);
  }
  const order = validateStepOrder(parsed.data.steps);
  if (order) throw new AppError('VALIDATION_ERROR', 400, `Fluxo inválido: ${order}.`);
  return parsed.data;
}

const wfPath = (ws: string) => `workspaces/${ws}/workflows`;
const execPath = (ws: string) => `workspaces/${ws}/workflowExecutions`;

async function loadDefinition(fs: Firestore, workspaceId: string, id: string) {
  const d = await fs.get(`${wfPath(workspaceId)}/${id}`);
  if (!d) throw notFound();
  const raw = JSON.parse(d.steps as string) as Array<{ kind: string; config: unknown }>;
  const def = { id, name: d.name as string, updatedAt: d.updatedAt as number };
  return { def, steps: raw.map((s) => stepSchema.parse({ kind: s.kind, config: s.config ?? {} })) };
}

const stepsJson = (steps: WorkflowStep[]) =>
  JSON.stringify(steps.map((s) => ({ kind: s.kind, config: s.config })));

workflowRoutes.get('/:workspaceId/workflows', requireWorkspacePermission('read'), async (c) => {
  const { workspaceId } = c.get('member');
  const fs = requireFirestore(c.get('deps'));
  const rows = await fs.query(wfPath(workspaceId), {
    orderBy: [{ field: 'updatedAt', dir: 'desc' }],
    limit: MAX_WORKFLOWS_PER_WORKSPACE,
  });
  return c.json({
    workflows: rows.map((r) => ({
      id: r.id,
      name: r.data.name as string,
      updatedAt: r.data.updatedAt as number,
      steps: (r.data.stepCount as number) ?? 0,
    })),
    max: MAX_WORKFLOWS_PER_WORKSPACE,
  });
});

workflowRoutes.post('/:workspaceId/workflows', requireWorkspacePermission('edit'), async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { workspaceId } = c.get('member');
  const user = c.get('user');
  const input = checkDefinition(await c.req.json().catch(() => null));
  if ((await fs.count(wfPath(workspaceId))) >= MAX_WORKFLOWS_PER_WORKSPACE) {
    throw new AppError(
      'QUOTA_EXCEEDED',
      429,
      `Limite de ${MAX_WORKFLOWS_PER_WORKSPACE} workflows.`,
    );
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  await fs.commit([
    {
      op: 'create',
      path: `${wfPath(workspaceId)}/${id}`,
      data: {
        name: input.name,
        steps: stepsJson(input.steps),
        stepCount: input.steps.length,
        createdBy: user.id,
        createdAt: now,
        updatedAt: now,
      },
    },
    auditWrite(
      {
        userId: user.id,
        workspaceId,
        action: 'workflow.created',
        targetType: 'workflow',
        targetId: id,
        meta: { steps: input.steps.length },
      },
      now,
    ),
  ]);
  return c.json({ id }, 201);
});

workflowRoutes.get('/:workspaceId/workflows/:id', requireWorkspacePermission('read'), async (c) => {
  const { workspaceId } = c.get('member');
  const { def, steps } = await loadDefinition(
    requireFirestore(c.get('deps')),
    workspaceId,
    c.req.param('id'),
  );
  return c.json({
    id: def.id,
    name: def.name,
    updatedAt: def.updatedAt,
    steps,
    inputs: requiredInputs(steps),
  });
});

workflowRoutes.put('/:workspaceId/workflows/:id', requireWorkspacePermission('edit'), async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { workspaceId } = c.get('member');
  const { def } = await loadDefinition(fs, workspaceId, c.req.param('id'));
  const input = checkDefinition(await c.req.json().catch(() => null));
  const now = Date.now();
  await fs.commit([
    {
      op: 'update',
      path: `${wfPath(workspaceId)}/${def.id}`,
      data: {
        name: input.name,
        steps: stepsJson(input.steps),
        stepCount: input.steps.length,
        updatedAt: now,
      },
    },
    auditWrite(
      {
        userId: c.get('user').id,
        workspaceId,
        action: 'workflow.updated',
        targetType: 'workflow',
        targetId: def.id,
      },
      now,
    ),
  ]);
  return c.json({ id: def.id });
});

workflowRoutes.delete(
  '/:workspaceId/workflows/:id',
  requireWorkspacePermission('delete'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const { def } = await loadDefinition(fs, workspaceId, c.req.param('id'));
    // As execuções do workflow saem junto (antes: ON DELETE CASCADE).
    const execs = await fs.query(execPath(workspaceId), {
      where: [{ field: 'workflowId', op: '==', value: def.id }],
      limit: 400,
    });
    await fs.commit([
      { op: 'delete', path: `${wfPath(workspaceId)}/${def.id}` },
      ...execs.map((e) => ({ op: 'delete' as const, path: e.path })),
      auditWrite({
        userId: c.get('user').id,
        workspaceId,
        action: 'workflow.deleted',
        targetType: 'workflow',
        targetId: def.id,
      }),
    ]);
    return c.json({ deleted: true });
  },
);

// ---------- execução ----------

const runSchema = z.strictObject({
  primaryDocumentId: z.string().max(64).optional(),
  secondaryDocumentId: z.string().max(64).optional(),
});

interface ExecRow {
  id: string;
  workflowId: string;
  status: string;
  startedAt: number;
  finishedAt: number | null;
  stepLog: string | null;
}

const toExec = (id: string, d: Record<string, unknown>): ExecRow => ({
  id,
  workflowId: d.workflowId as string,
  status: d.status as string,
  startedAt: d.startedAt as number,
  finishedAt: (d.finishedAt as number | null) ?? null,
  stepLog: (d.stepLog as string | null) ?? null,
});

function view(row: ExecRow, state: State | null) {
  return {
    id: row.id,
    workflowId: row.workflowId,
    status: row.status as ExecutionStatus,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    startedBy: state?.startedBy ?? null,
    usedMs: state?.usedMs ?? 0,
    steps: state?.steps.map((s, i) => ({ position: i + 1, kind: s.kind })) ?? [],
    log: state?.entries ?? [],
  };
}

const parseState = (row: { stepLog: string | null }): State | null => {
  try {
    return row.stepLog ? (JSON.parse(row.stepLog) as State) : null;
  } catch {
    return null;
  }
};

async function notify(
  fs: Firestore,
  userIds: string[],
  kind: string,
  data: { executionId: string; workflowId: string; workflowName: string },
) {
  const writes = notificationWrites(userIds, kind, data);
  if (writes.length) await fs.commit(writes);
}

/** Quem pode aprovar: membros com a permissão; em time, nunca quem iniciou a execução. */
async function approverIds(fs: Firestore, workspaceId: string, starter: string): Promise<string[]> {
  const members = await fs.query(`workspaces/${workspaceId}/members`, { limit: 500 });
  if (members.length <= 1) return [starter]; // workspace pessoal: o próprio usuário
  return members
    .filter((m) => isRole(m.data.role) && can(m.data.role, 'approve'))
    .map((m) => m.id)
    .filter((id) => id !== starter);
}

/** Roda o motor a partir de `state.nextIndex` e grava o resultado. */
async function advance(opts: {
  fs: Firestore;
  workspaceId: string;
  executionId: string;
  workflowId: string;
  workflowName: string;
  state: State;
  limits: Limits;
  userId: string;
}): Promise<{ status: ExecutionStatus; state: State; row: ExecRow }> {
  const { fs, state } = opts;
  const out = await runWorkflow({
    steps: state.steps,
    startIndex: state.nextIndex,
    ctx: state.ctx ?? {},
    usedMs: state.usedMs,
    limits: opts.limits,
    execute: makeExecutor({
      fs,
      workspaceId: opts.workspaceId,
      userId: opts.userId,
      inputs: state.inputs,
    }),
  });
  const finished = out.status !== 'awaiting_approval';
  const next: State = {
    ...state,
    entries: [...state.entries, ...out.log],
    nextIndex: out.nextIndex,
    usedMs: out.usedMs,
    // O contexto traz dados extraídos: só fica guardado enquanto a execução espera aprovação.
    ctx: finished ? null : out.ctx,
  };
  const path = `${execPath(opts.workspaceId)}/${opts.executionId}`;
  await fs.update(path, {
    status: out.status,
    stepLog: JSON.stringify(next),
    finishedAt: finished ? Date.now() : null,
  });

  const data = {
    executionId: opts.executionId,
    workflowId: opts.workflowId,
    workflowName: opts.workflowName,
  };
  if (out.status === 'awaiting_approval') {
    await notify(
      fs,
      await approverIds(fs, opts.workspaceId, state.startedBy),
      'workflow_approval_pending',
      data,
    );
  } else {
    await notify(fs, [state.startedBy], `workflow_${out.status}`, data);
  }
  const row = toExec(opts.executionId, (await fs.get(path)) ?? {});
  return { status: out.status, state: next, row };
}

workflowRoutes.post(
  '/:workspaceId/workflows/:id/run',
  requireWorkspacePermission('edit'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { config } = c.get('deps');
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    const { def, steps } = await loadDefinition(fs, workspaceId, c.req.param('id'));
    const body = await parseBody(c, runSchema);

    const needed = requiredInputs(steps);
    const inputs: Inputs = {};
    if (body.primaryDocumentId) inputs.primary = body.primaryDocumentId;
    if (body.secondaryDocumentId) inputs.secondary = body.secondaryDocumentId;
    for (const n of needed) {
      if (!inputs[n])
        throw new AppError('VALIDATION_ERROR', 400, `Informe o documento da entrada "${n}".`);
    }
    // As entradas precisam ser documentos DESTE workspace (isolamento entre workspaces).
    for (const [n, id] of Object.entries(inputs)) {
      const found = await getDocument(fs, workspaceId, id);
      if (!found)
        throw new AppError('NOT_FOUND', 404, `Documento da entrada "${n}" não encontrado.`);
      await assertFolderAccess(c, found.folderId, 'read');
    }

    const executionId = crypto.randomUUID();
    const state: State = {
      v: 1,
      steps,
      inputs,
      startedBy: user.id,
      ctx: {},
      entries: [],
      nextIndex: 0,
      usedMs: 0,
    };
    const now = Date.now();
    await fs.commit([
      {
        op: 'create',
        path: `${execPath(workspaceId)}/${executionId}`,
        data: {
          workflowId: def.id,
          status: 'running',
          stepLog: JSON.stringify(state),
          startedAt: now,
          finishedAt: null,
        },
      },
      auditWrite(
        {
          userId: user.id,
          workspaceId,
          action: 'workflow.started',
          targetType: 'workflow_execution',
          targetId: executionId,
        },
        now,
      ),
    ]);

    const result = await advance({
      fs,
      workspaceId,
      executionId,
      workflowId: def.id,
      workflowName: def.name,
      state,
      limits: config.workflowLimits ?? {},
      userId: user.id,
    });
    return c.json(view(result.row, result.state), 201);
  },
);

async function loadExecution(fs: Firestore, workspaceId: string, id: string) {
  const d = await fs.get(`${execPath(workspaceId)}/${id}`);
  if (!d) throw notFound();
  const row = toExec(id, d);
  const def = await fs.get(`${wfPath(workspaceId)}/${row.workflowId}`);
  return { row, name: (def?.name as string | undefined) ?? '', state: parseState(row) };
}

workflowRoutes.get(
  '/:workspaceId/workflows/:id/executions',
  requireWorkspacePermission('read'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const { def } = await loadDefinition(fs, workspaceId, c.req.param('id'));
    const rows = await fs.query(execPath(workspaceId), {
      where: [{ field: 'workflowId', op: '==', value: def.id }],
      orderBy: [{ field: 'startedAt', dir: 'desc' }],
      limit: 20,
    });
    return c.json({
      executions: rows.map((r) => {
        const e = toExec(r.id, r.data);
        return view(e, parseState(e));
      }),
    });
  },
);

workflowRoutes.get(
  '/:workspaceId/workflow-executions/:eid',
  requireWorkspacePermission('read'),
  async (c) => {
    const { workspaceId } = c.get('member');
    const { row, state, name } = await loadExecution(
      requireFirestore(c.get('deps')),
      workspaceId,
      c.req.param('eid'),
    );
    return c.json({ ...view(row, state), workflowName: name });
  },
);

// ---------- decisão de aprovação ----------

const decisionSchema = z.strictObject({
  decision: z.enum(['approved', 'rejected']),
  note: z.string().trim().max(500).optional(),
  /** Workspace pessoal: confirmação explícita de que a aprovação não pode ser desfeita. */
  confirm: z.boolean().optional(),
});

workflowRoutes.post(
  '/:workspaceId/workflow-executions/:eid/decision',
  requireWorkspacePermission('approve'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { config } = c.get('deps');
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    const body = await parseBody(c, decisionSchema);
    const { row, state, name } = await loadExecution(fs, workspaceId, c.req.param('eid'));
    if (row.status !== 'awaiting_approval' || !state) {
      throw new AppError('CONFLICT', 409, 'Esta execução não está aguardando aprovação.');
    }
    const personal = (await fs.count(`workspaces/${workspaceId}/members`)) <= 1;
    if (!personal && state.startedBy === user.id) {
      // Separação de funções: em equipe, quem iniciou não aprova a própria execução.
      throw forbidden();
    }
    if (personal && body.decision === 'approved' && body.confirm !== true) {
      throw new AppError(
        'VALIDATION_ERROR',
        400,
        'Em workspace pessoal, confirme que entende que a aprovação não pode ser desfeita.',
      );
    }

    // "Reivindica" a execução: só um pedido consegue sair de awaiting_approval (transação).
    const path = `${execPath(workspaceId)}/${row.id}`;
    const claimed = await fs.transaction(async (tx) => {
      const cur = await tx.get(path);
      if (!cur || cur.status !== 'awaiting_approval') return false;
      tx.write({ op: 'update', path, data: { status: 'running' } });
      return true;
    });
    if (!claimed) throw new AppError('CONFLICT', 409, 'Esta execução já foi decidida.');

    const now = Date.now();
    const idx = state.nextIndex; // passo de aprovação
    const entries = state.entries.map((e) =>
      e.position === idx + 1 && e.status === 'awaiting_approval'
        ? {
            ...e,
            status: (body.decision === 'approved'
              ? 'completed'
              : 'rejected') as StepLogEntry['status'],
            finishedAt: now,
            result: { decision: body.decision, decidedBy: user.id },
          }
        : e,
    );
    await fs.commit([
      {
        op: 'create',
        path: `workspaces/${workspaceId}/approvals/${crypto.randomUUID()}`,
        data: {
          subjectType: 'workflow_execution',
          subjectId: row.id,
          decidedBy: user.id,
          decision: body.decision,
          note: body.note ?? null,
          decidedAt: now,
        },
      },
      auditWrite(
        {
          userId: user.id,
          workspaceId,
          action: `workflow.${body.decision}`,
          targetType: 'workflow_execution',
          targetId: row.id,
        },
        now,
      ),
    ]);

    const data = { executionId: row.id, workflowId: row.workflowId, workflowName: name };
    if (body.decision === 'rejected') {
      const next: State = { ...state, entries, ctx: null };
      await fs.update(path, { status: 'rejected', stepLog: JSON.stringify(next), finishedAt: now });
      await notify(fs, [state.startedBy], 'workflow_rejected', data);
      return c.json(view(toExec(row.id, (await fs.get(path)) ?? {}), next));
    }

    const result = await advance({
      fs,
      workspaceId,
      executionId: row.id,
      workflowId: row.workflowId,
      workflowName: name,
      state: { ...state, entries, nextIndex: idx + 1 },
      limits: config.workflowLimits ?? {},
      userId: state.startedBy,
    });
    return c.json(view(result.row, result.state));
  },
);

workflowRoutes.post(
  '/:workspaceId/workflow-executions/:eid/cancel',
  requireWorkspacePermission('edit'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const { row, state } = await loadExecution(fs, workspaceId, c.req.param('eid'));
    const path = `${execPath(workspaceId)}/${row.id}`;
    const now = Date.now();
    const cancelled = await fs.transaction(async (tx) => {
      const cur = await tx.get(path);
      if (!cur || cur.status !== 'awaiting_approval') return false;
      tx.write({
        op: 'update',
        path,
        data: {
          status: 'cancelled',
          finishedAt: now,
          stepLog: state ? JSON.stringify({ ...state, ctx: null }) : row.stepLog,
        },
      });
      return true;
    });
    if (!cancelled)
      throw new AppError(
        'CONFLICT',
        409,
        'Só execuções aguardando aprovação podem ser canceladas.',
      );
    await fs.commit([
      auditWrite(
        {
          userId: c.get('user').id,
          workspaceId,
          action: 'workflow.cancelled',
          targetType: 'workflow_execution',
          targetId: row.id,
        },
        now,
      ),
    ]);
    return c.json({ cancelled: true });
  },
);
