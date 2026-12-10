/**
 * Executores dos passos (D15). Todos leves: só leem a análise JÁ GRAVADA (Fase 3) e escrevem no
 * máximo um documento criado. Nada sai do DocuPilot: sem e-mail, webhook, assinatura ou protocolo.
 * Erro inesperado (ex.: banco) vira `RetryableError`; falha de regra vira `fail` e não é repetida.
 */
import {
  applyValues,
  compareFieldSets,
  getTemplate,
  missingTypes,
  pickFieldValue,
  RetryableError,
  type FieldLike,
  type StepExecutor,
} from '@docupilot/shared';
import { MAX_GENERATED_PER_WORKSPACE } from '../routes/generated';
import type { Firestore } from '../firestore/client';
import { fieldsPath, findingsPath, getDocument } from '../store/documents';
import { AppError } from '../errors';

export type Inputs = { primary?: string; secondary?: string };
const MAX_FIELDS_PER_DOC = 300;

interface Ctx {
  fields?: { primary?: FieldLike[]; secondary?: FieldLike[] };
  inconsistencies?: { primary?: number; secondary?: number };
  compare?: unknown;
  generatedId?: string;
  unresolved?: Array<{ placeholder: string; reason: string }>;
}

export function makeExecutor(opts: {
  fs: Firestore;
  workspaceId: string;
  userId: string;
  inputs: Inputs;
}): StepExecutor {
  const { fs, workspaceId, userId, inputs } = opts;

  return async (step, rawCtx) => {
    const ctx = rawCtx as Ctx;
    try {
      switch (step.kind) {
        case 'input_extract': {
          const which = (step.config as { input: 'primary' | 'secondary' }).input;
          const documentId = inputs[which];
          if (!documentId) return { kind: 'fail', error: `entrada "${which}" não informada` };
          const doc = await getDocument(fs, workspaceId, documentId);
          if (!doc)
            return { kind: 'fail', error: `documento da entrada "${which}" não encontrado` };
          const analysis = doc.analysis as { versionId?: string; runId?: string } | null;
          if (!analysis?.runId || analysis.versionId !== doc.currentVersionId) {
            return {
              kind: 'fail',
              error: `o documento da entrada "${which}" não tem análise atualizada; analise-o antes`,
            };
          }
          const where = [{ field: 'runId', op: '==' as const, value: analysis.runId }];
          const fieldDocs = await fs.query(fieldsPath(workspaceId, doc.id), {
            where,
            limit: MAX_FIELDS_PER_DOC,
          });
          const rows = fieldDocs.map((r) => ({
            fieldType: r.data.fieldType as string,
            normalizedValue: r.data.normalizedValue as string,
            label: (r.data.label as string | null) ?? null,
          }));
          const inconsistencies = await fs.count(findingsPath(workspaceId, doc.id), where);
          return {
            kind: 'done',
            result: { input: which, fields: rows.length, inconsistencies },
            ctx: {
              fields: { ...ctx.fields, [which]: rows },
              inconsistencies: { ...ctx.inconsistencies, [which]: inconsistencies },
            },
          };
        }

        case 'validate': {
          const cfg = step.config as { requiredTypes: string[]; failOnInconsistency: boolean };
          const missing = missingTypes(ctx.fields?.primary ?? [], cfg.requiredTypes);
          const incons = Object.values(ctx.inconsistencies ?? {}).reduce((a, b) => a + (b ?? 0), 0);
          if (missing.length)
            return { kind: 'fail', error: `campos ausentes: ${missing.join(', ')}` };
          if (cfg.failOnInconsistency && incons > 0) {
            return { kind: 'fail', error: `${incons} inconsistência(s) apontada(s) na análise` };
          }
          return { kind: 'done', result: { missing: [], inconsistencies: incons } };
        }

        case 'compare': {
          const cmp = compareFieldSets(ctx.fields?.primary ?? [], ctx.fields?.secondary ?? []);
          return {
            kind: 'done',
            result: { equal: cmp.equal, changed: cmp.changed, onlyA: cmp.onlyA, onlyB: cmp.onlyB },
            ctx: { compare: cmp },
          };
        }

        case 'generate': {
          const cfg = step.config as {
            templateKey: string;
            title: string;
            mapping: Record<string, { fieldType: string; label?: string }>;
          };
          const tpl = getTemplate(cfg.templateKey);
          if (!tpl) return { kind: 'fail', error: 'modelo desconhecido' };
          const values: Record<string, string> = {};
          const unresolved: Array<{ placeholder: string; reason: string }> = [];
          for (const [ph, m] of Object.entries(cfg.mapping)) {
            const pick = pickFieldValue(ctx.fields?.primary ?? [], m);
            if (pick.value === null) unresolved.push({ placeholder: ph, reason: pick.reason });
            else values[ph] = pick.value;
          }
          if (
            (await fs.count(`workspaces/${workspaceId}/generated`)) >= MAX_GENERATED_PER_WORKSPACE
          ) {
            return { kind: 'fail', error: 'limite de documentos criados atingido' };
          }
          const id = crypto.randomUUID();
          const now = Date.now();
          await fs.create(`workspaces/${workspaceId}/generated/${id}`, {
            title: cfg.title,
            content: JSON.stringify(applyValues(tpl.doc, values)),
            version: 1,
            createdBy: userId,
            createdAt: now,
            updatedAt: now,
          });
          return {
            kind: 'done',
            result: { generatedId: id, filled: Object.keys(values).length, unresolved },
            ctx: { generatedId: id, unresolved },
          };
        }

        case 'approval':
          return { kind: 'pause', result: { waiting: true } };

        case 'output':
          return {
            kind: 'done',
            result: {
              generatedId: ctx.generatedId ?? null,
              compared: Boolean(ctx.compare),
              unresolved: ctx.unresolved?.length ?? 0,
            },
          };
      }
    } catch (err) {
      if (err instanceof AppError) return { kind: 'fail', error: err.message };
      throw new RetryableError(err instanceof Error ? err.message : 'erro transitório');
    }
  };
}
