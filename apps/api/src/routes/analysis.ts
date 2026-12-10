/**
 * Análise estruturada (Fase 3). O navegador extrai (D1/D12); aqui o servidor RECONFERE cada campo
 * contra o texto armazenado: o `raw_value` precisa estar exatamente no intervalo informado e o
 * padrão precisa reproduzi-lo. Valor normalizado, confiança e origem são regenerados no servidor.
 *
 * Firestore (Fase 9): o resumo da análise fica em `documents/{id}.analysis` (com `runId`); campos e
 * inconsistências ficam em subcoleções marcadas com o `runId`. A troca é o commit atômico do
 * ponteiro; a limpeza da execução anterior é best-effort (dados órfãos nunca são lidos).
 */
import { Hono } from 'hono';
import {
  annexKeyFromFileName,
  analysisSchema,
  canCompareSimilarity,
  detectDateConflicts,
  detectEmptyRequiredAcroform,
  detectMoneyConflicts,
  hammingDistance,
  isExactDuplicate,
  MAX_SOURCES_PER_FIELD,
  RULES,
  SIMILAR_MAX_DISTANCE,
  SNIPPET_CLOSE,
  SNIPPET_OPEN,
  verifyCandidate,
  verifyField,
  type Finding,
  type Lang,
} from '@docupilot/shared';
import type { Write } from '../firestore/client';
import { getFolderAccess, loadAccessibleDocument } from '../access';
import { AppError } from '../errors';
import { requireFirestore } from '../firestoreDeps';
import { parseBody } from '../http';
import { requireAuth } from '../middleware/auth';
import { requireWorkspacePermission } from '../middleware/workspace';
import { loadQuotas } from '../quotas';
import {
  deleteWhere,
  docPath,
  fieldsPath,
  findingsPath,
  hashesPath,
  listDocuments,
  pagesPath,
  usageAmount,
  usageIncrement,
} from '../store/documents';
import { auditWrite } from '../store/identity';
import type { AppVariables } from '../types';

export const analysisRoutes = new Hono<{ Variables: AppVariables }>();
analysisRoutes.use('*', requireAuth);

const MAX_FINDINGS = 50;
const WRITE_CHUNK = 400;

/** Trecho de ~60 caracteres para cada lado, com o valor marcado. Sempre gerado no servidor. */
export function snippetAround(text: string, start: number, end: number): string {
  const from = Math.max(0, start - 60);
  const to = Math.min(text.length, end + 60);
  const flat = (s: string) => s.replace(/\s+/g, ' ');
  return `${from > 0 ? '…' : ''}${flat(text.slice(from, start))}${SNIPPET_OPEN}${flat(text.slice(start, end))}${SNIPPET_CLOSE}${flat(text.slice(end, to))}${to < text.length ? '…' : ''}`;
}

function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

interface StoredFinding {
  ruleId: string;
  category: string;
  evidence: Array<{ pageNumber: number; snippet: string }>;
  detail: Record<string, string>;
  reportedBy: 'server' | 'client';
}

// ---------- POST: grava a análise ----------

analysisRoutes.post(
  '/:workspaceId/documents/:documentId/analysis',
  requireWorkspacePermission('edit'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    const input = await parseBody(c, analysisSchema);
    const doc = await loadAccessibleDocument(c, c.req.param('documentId'));
    if (!doc.currentVersionId || doc.status !== 'extracted') {
      throw new AppError('CONFLICT', 409, 'O documento ainda não tem texto extraído.');
    }
    const versionId = doc.currentVersionId;

    const quotas = await loadQuotas(fs);
    const used = await usageAmount(fs, workspaceId, 'analyses');
    if (used >= quotas.analysesPerMonth) {
      throw new AppError('QUOTA_EXCEEDED', 429, 'Limite mensal de análises atingido.', {
        limit: quotas.analysesPerMonth,
      });
    }

    // texto das páginas citadas (e só delas)
    const pageNumbers = [
      ...new Set([
        ...input.fields.map((f) => f.page_number),
        ...input.candidates.map((x) => x.page_number),
      ]),
    ];
    const pageText = new Map<number, string>();
    for (const part of chunk(pageNumbers, 30)) {
      const rows = await fs.query(pagesPath(workspaceId), {
        where: [
          { field: 'versionId', op: '==', value: versionId },
          { field: 'pageNumber', op: 'in', value: part },
        ],
        limit: 30,
      });
      for (const r of rows) pageText.set(r.data.pageNumber as number, r.data.text as string);
    }

    // 1) campos: reconferência
    const language = input.language as Lang;
    type Verified = ReturnType<typeof verifyField> & object;
    const verified: Array<{ f: Verified; snippet: string }> = [];
    let rejected = 0;
    for (const sub of input.fields) {
      const text = pageText.get(sub.page_number);
      const f = text === undefined ? null : verifyField(sub, text, doc.id, language);
      if (!f || text === undefined) {
        rejected++;
        continue;
      }
      verified.push({ f, snippet: snippetAround(text, f.text_span_start, f.text_span_end) });
    }
    if (input.fields.length > 0 && verified.length === 0) {
      throw new AppError(
        'VALIDATION_ERROR',
        400,
        'Nenhum campo enviado confere com o texto do documento.',
      );
    }

    // agrupa ocorrências do mesmo valor em um campo com várias fontes
    interface Group {
      id: string;
      first: Verified;
      sources: Array<{ f: Verified; snippet: string }>;
      occurrences: number;
    }
    const groups = new Map<string, Group>();
    for (const v of verified) {
      const key = `${v.f.field_type}|${v.f.pattern_id}|${v.f.normalized_value}`;
      let g = groups.get(key);
      if (!g) {
        g = { id: crypto.randomUUID(), first: v.f, sources: [], occurrences: 0 };
        groups.set(key, g);
      }
      g.occurrences++;
      if (g.sources.length < MAX_SOURCES_PER_FIELD) g.sources.push(v);
    }

    // 2) inconsistências
    const findings: StoredFinding[] = [];
    const toStored = (
      fd: Finding,
      reportedBy: 'server' | 'client',
      texts: Map<number, string>,
    ): StoredFinding => ({
      ruleId: fd.ruleId,
      category: fd.category,
      detail: fd.detail,
      reportedBy,
      evidence: fd.evidence.map((e) => {
        const t = texts.get(e.pageNumber);
        return {
          pageNumber: e.pageNumber,
          snippet: t && e.end > e.start ? snippetAround(t, e.start, e.end) : '',
        };
      }),
    });
    const labeled = verified.map((v) => v.f);
    for (const fd of [...detectDateConflicts(labeled), ...detectMoneyConflicts(labeled)])
      findings.push(toStored(fd, 'server', pageText));

    // candidatos reconferidos
    const annexMentions = new Map<
      string,
      { page: number; start: number; end: number; raw: string }
    >();
    for (const cand of input.candidates) {
      const text = pageText.get(cand.page_number);
      if (text === undefined) continue;
      const check = verifyCandidate(cand, text);
      if (!check.ok) {
        rejected++;
        continue;
      }
      if (cand.rule === 'annex_mention') {
        if (check.key && !annexMentions.has(check.key))
          annexMentions.set(check.key, {
            page: cand.page_number,
            start: cand.start,
            end: cand.end,
            raw: cand.raw,
          });
      } else {
        findings.push(
          toStored(
            {
              ruleId: 'cpf_cnpj_dv_invalid',
              category: RULES.cpf_cnpj_dv_invalid,
              evidence: [
                { pageNumber: cand.page_number, start: cand.start, end: cand.end, raw: cand.raw },
              ],
              detail: { kind: cand.rule === 'invalid_cpf' ? 'CPF' : 'CNPJ' },
            },
            'server',
            pageText,
          ),
        );
      }
    }
    if (annexMentions.size > 0) {
      const names = await listDocuments(fs, workspaceId);
      const have = new Set<string>();
      for (const d of names) {
        const k = annexKeyFromFileName(d.name);
        if (k) have.add(k);
      }
      const own = annexKeyFromFileName(doc.name);
      for (const [key, m] of annexMentions) {
        if (have.has(key) || key === own) continue;
        findings.push(
          toStored(
            {
              ruleId: 'missing_annex_reference',
              category: RULES.missing_annex_reference,
              evidence: [{ pageNumber: m.page, start: m.start, end: m.end, raw: m.raw }],
              detail: { annex: m.raw },
            },
            'server',
            pageText,
          ),
        );
      }
    }
    for (const fd of detectEmptyRequiredAcroform(input.acroform))
      findings.push(toStored(fd, 'client', pageText));
    const storedFindings = findings.slice(0, MAX_FINDINGS);

    // 3) escrita: nova execução (runId) primeiro; depois o ponteiro, atomicamente
    const now = Date.now();
    const runId = crypto.randomUUID();
    const fieldWrites: Write[] = [...groups.values()].map((g, i) => ({
      op: 'create' as const,
      path: `${fieldsPath(workspaceId, doc.id)}/${runId}__${String(i).padStart(5, '0')}`,
      data: {
        runId,
        fieldType: g.first.field_type,
        rawValue: g.first.raw_value,
        normalizedValue: g.first.normalized_value,
        label: g.first.label ?? null,
        patternId: g.first.pattern_id,
        confidence: g.first.confidence,
        sourceKind: g.first.source_kind,
        sources: g.sources.map((s) => ({
          pageNumber: s.f.page_number,
          start: s.f.text_span_start,
          end: s.f.text_span_end,
          snippet: s.snippet,
        })),
        createdAt: now,
      },
    }));
    const findingWrites: Write[] = storedFindings.map((fd, i) => ({
      op: 'create' as const,
      path: `${findingsPath(workspaceId, doc.id)}/${runId}__${String(i).padStart(3, '0')}`,
      data: { runId, ...fd, createdAt: now },
    }));
    const sourcesCount = fieldWrites.reduce(
      (n, w) => n + (w.op === 'create' ? (w.data.sources as unknown[]).length : 0),
      0,
    );
    const meta = {
      versionId,
      language: input.language,
      analyzedAt: now,
      fields: fieldWrites.length,
      occurrences: verified.length,
      sources: sourcesCount,
      rejected,
      truncated: input.truncated ?? { fields: 0, candidates: 0 },
      hasSimhash: Boolean(input.simhash),
    };
    for (const part of chunk([...fieldWrites, ...findingWrites], WRITE_CHUNK)) {
      await fs.commit(part);
    }
    const previousRun = (doc.analysis?.runId as string | undefined) ?? null;
    await fs.commit([
      {
        op: 'update',
        path: docPath(workspaceId, doc.id),
        data: {
          analysis: { ...meta, runId },
          simhash: input.simhash ?? null,
          ...(doc.metadata
            ? {
                metadata: {
                  ...doc.metadata,
                  language: input.language === 'und' ? null : input.language,
                },
              }
            : {}),
        },
      },
      {
        op: 'update',
        path: `${hashesPath(workspaceId)}/${versionId}`,
        data: { simhash: input.simhash ?? null },
      },
      usageIncrement(workspaceId, 'analyses'),
      auditWrite(
        {
          userId: user.id,
          workspaceId,
          action: 'analysis.saved',
          targetType: 'document',
          targetId: doc.id,
          meta: { fields: fieldWrites.length, findings: storedFindings.length, rejected },
        },
        now,
      ),
    ]);
    // limpeza best-effort da execução anterior (nunca é lida: o ponteiro mudou)
    if (previousRun) {
      const where = [{ field: 'runId', op: '==' as const, value: previousRun }];
      await Promise.allSettled([
        deleteWhere(fs, fieldsPath(workspaceId, doc.id), where),
        deleteWhere(fs, findingsPath(workspaceId, doc.id), where),
      ]);
    }

    return c.json({
      analysis: meta,
      fields: fieldWrites.length,
      inconsistencies: storedFindings.length,
      rejected,
    });
  },
);

// ---------- GET: lê a análise + duplicados ----------

analysisRoutes.get(
  '/:workspaceId/documents/:documentId/analysis',
  requireWorkspacePermission('read'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const doc = await loadAccessibleDocument(c, c.req.param('documentId'));

    const meta = doc.analysis as
      ({ versionId: string; runId: string } & Record<string, unknown>) | null;
    const fresh = Boolean(meta && meta.versionId === doc.currentVersionId);

    let fields: unknown[] = [];
    let inconsistencies: unknown[] = [];
    if (fresh && meta) {
      const where = [{ field: 'runId', op: '==' as const, value: meta.runId }];
      const [fieldRows, findingRows] = await Promise.all([
        fs.query(fieldsPath(workspaceId, doc.id), { where, limit: 1000 }),
        fs.query(findingsPath(workspaceId, doc.id), { where, limit: 100 }),
      ]);
      fields = fieldRows
        .map((r) => ({
          id: r.id.split('__')[1] ?? r.id,
          fieldType: r.data.fieldType as string,
          rawValue: r.data.rawValue as string,
          normalizedValue: r.data.normalizedValue as string,
          label: (r.data.label as string | null) ?? null,
          patternId: r.data.patternId as string,
          confidence: r.data.confidence as number,
          sourceKind: r.data.sourceKind as string,
          sources: [
            ...((r.data.sources as Array<{
              pageNumber: number;
              start: number;
              end: number;
              snippet: string;
            }>) ?? []),
          ].sort((a, b) => a.pageNumber - b.pageNumber || a.start - b.start),
        }))
        .sort(
          (a, b) =>
            a.fieldType.localeCompare(b.fieldType) ||
            a.normalizedValue.localeCompare(b.normalizedValue),
        );
      inconsistencies = findingRows
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((r) => {
          const rest: Record<string, unknown> = { ...r.data };
          delete rest.runId;
          delete rest.createdAt;
          return { id: r.id, ...rest };
        });
    }

    // duplicados são calculados na hora (dependem dos outros documentos do workspace)
    const exact: Array<{ documentId: string; name: string }> = [];
    const similar: Array<{ documentId: string; name: string; distance: number }> = [];
    if (doc.currentVersionId && doc.sha256) {
      const mine = { sha256: doc.sha256, simhash: doc.simhash };
      const others = (await listDocuments(fs, workspaceId)).filter(
        (o) => o.id !== doc.id && o.currentVersionId && o.sha256,
      );
      const mineComparable = canCompareSimilarity({ status: doc.status, simhash: mine.simhash });
      const access = await getFolderAccess(c);
      for (const o of others) {
        // Documentos em pastas restritas que o usuário não vê não entram na comparação.
        if (access.level(o.folderId) === 'none') continue;
        if (isExactDuplicate(mine.sha256, o.sha256 as string)) {
          exact.push({ documentId: o.id, name: o.name });
        } else if (
          mineComparable &&
          canCompareSimilarity({ status: o.status, simhash: o.simhash })
        ) {
          const distance = hammingDistance(mine.simhash as string, o.simhash as string);
          if (distance <= SIMILAR_MAX_DISTANCE)
            similar.push({ documentId: o.id, name: o.name, distance });
        }
      }
      similar.sort((a, b) => a.distance - b.distance);
    }

    return c.json({
      status: meta ? (fresh ? 'fresh' : 'stale') : 'none',
      analysis: fresh ? meta : null,
      fields,
      inconsistencies,
      duplicates: { exact, similar, similarThreshold: SIMILAR_MAX_DISTANCE },
    });
  },
);
