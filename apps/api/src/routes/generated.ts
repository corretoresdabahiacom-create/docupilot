/**
 * Documentos criados no editor (Fase 6, D15). O conteúdo é Tiptap JSON gravado em
 * `workspaces/{ws}/generated/{id}.content` (string) e SEMPRE revalidado aqui (o navegador não é confiável).
 * Edição concorrente: PUT exige a `version` lida; se mudou, 409 e nada é sobrescrito.
 * As exportações (PDF/DOCX/HTML/MD/TXT) são geradas no navegador; este módulo só autoriza,
 * conta a cota mensal e audita.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import {
  DOC_EXPORT_FORMATS,
  emptyDoc,
  findPlaceholders,
  getTemplate,
  MAX_TITLE_CHARS,
  parseDoc,
  templateDoc,
  validateDoc,
  type DocRoot,
} from '@docupilot/shared';
import { AppError, notFound } from '../errors';
import type { Firestore } from '../firestore/client';
import { requireFirestore } from '../firestoreDeps';
import { parseBody } from '../http';
import { requireAuth } from '../middleware/auth';
import { requireWorkspacePermission } from '../middleware/workspace';
import { loadQuotas } from '../quotas';
import { usageAmount, usageIncrement } from '../store/documents';
import { auditWrite } from '../store/identity';
import type { AppVariables } from '../types';

export const MAX_GENERATED_PER_WORKSPACE = 200;

export const generatedRoutes = new Hono<{ Variables: AppVariables }>();
generatedRoutes.use('*', requireAuth);

const title = z.string().trim().min(1).max(MAX_TITLE_CHARS);
const createSchema = z.strictObject({
  title,
  template: z.string().max(30).optional(),
  values: z.record(z.string().max(40), z.string().max(500)).optional(),
  content: z.unknown().optional(),
});
const updateSchema = z.strictObject({
  title,
  content: z.unknown(),
  version: z.number().int().min(1),
});
const exportSchema = z.strictObject({ format: z.enum(DOC_EXPORT_FORMATS) });

const genPath = (ws: string) => `workspaces/${ws}/generated`;

function cleanContent(raw: unknown): DocRoot {
  const r = validateDoc(raw);
  if (!r.ok) throw new AppError('VALIDATION_ERROR', 400, `Conteúdo inválido: ${r.error}.`);
  return r.doc;
}

generatedRoutes.get('/:workspaceId/generated', requireWorkspacePermission('read'), async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { workspaceId } = c.get('member');
  const rows = await fs.query(genPath(workspaceId), {
    orderBy: [{ field: 'updatedAt', dir: 'desc' }],
    limit: MAX_GENERATED_PER_WORKSPACE,
  });
  return c.json({
    documents: rows.map((r) => ({
      id: r.id,
      title: r.data.title as string,
      version: r.data.version as number,
      updatedAt: r.data.updatedAt as number,
    })),
    max: MAX_GENERATED_PER_WORKSPACE,
  });
});

generatedRoutes.post('/:workspaceId/generated', requireWorkspacePermission('edit'), async (c) => {
  const fs = requireFirestore(c.get('deps'));
  const { workspaceId } = c.get('member');
  const user = c.get('user');
  const input = await parseBody(c, createSchema);

  let doc: DocRoot;
  if (input.template !== undefined) {
    if (!getTemplate(input.template))
      throw new AppError('VALIDATION_ERROR', 400, 'Modelo desconhecido.');
    doc = templateDoc(input.template, input.values) ?? emptyDoc();
  } else {
    doc = input.content === undefined ? emptyDoc() : cleanContent(input.content);
  }

  if ((await fs.count(genPath(workspaceId))) >= MAX_GENERATED_PER_WORKSPACE) {
    throw new AppError(
      'QUOTA_EXCEEDED',
      429,
      `Limite de ${MAX_GENERATED_PER_WORKSPACE} documentos criados.`,
    );
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  await fs.commit([
    {
      op: 'create',
      path: `${genPath(workspaceId)}/${id}`,
      data: {
        title: input.title,
        content: JSON.stringify(doc),
        version: 1,
        createdBy: user.id,
        createdAt: now,
        updatedAt: now,
      },
    },
    auditWrite(
      {
        userId: user.id,
        workspaceId,
        action: 'generated.created',
        targetType: 'generated_document',
        targetId: id,
        meta: input.template ? { template: input.template } : {},
      },
      now,
    ),
  ]);
  return c.json({ id, version: 1, placeholders: findPlaceholders(doc) }, 201);
});

async function load(fs: Firestore, workspaceId: string, id: string) {
  const row = await fs.get(`${genPath(workspaceId)}/${id}`);
  if (!row) throw notFound();
  return {
    id,
    title: row.title as string,
    content: row.content as string,
    version: row.version as number,
    updatedAt: row.updatedAt as number,
  };
}

generatedRoutes.get(
  '/:workspaceId/generated/:id',
  requireWorkspacePermission('read'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const row = await load(fs, workspaceId, c.req.param('id'));
    const parsed = parseDoc(row.content);
    if (!parsed.ok) throw new AppError('INTERNAL', 500, 'Documento armazenado ilegível.');
    return c.json({
      id: row.id,
      title: row.title,
      version: row.version,
      updatedAt: row.updatedAt,
      content: parsed.doc,
      placeholders: findPlaceholders(parsed.doc),
    });
  },
);

generatedRoutes.put(
  '/:workspaceId/generated/:id',
  requireWorkspacePermission('edit'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    const row = await load(fs, workspaceId, c.req.param('id'));
    const input = await parseBody(c, updateSchema);
    const doc = cleanContent(input.content);
    const path = `${genPath(workspaceId)}/${row.id}`;
    // A versão é relida e conferida na mesma transação: edição concorrente nunca é sobrescrita.
    const newVersion = await fs.transaction(async (tx) => {
      const cur = await tx.get(path);
      if (!cur || cur.version !== input.version) return null;
      const next = input.version + 1;
      const now = Date.now();
      tx.write({
        op: 'update',
        path,
        data: { title: input.title, content: JSON.stringify(doc), version: next, updatedAt: now },
      });
      tx.write(
        auditWrite(
          {
            userId: user.id,
            workspaceId,
            action: 'generated.updated',
            targetType: 'generated_document',
            targetId: row.id,
          },
          now,
        ),
      );
      return next;
    });
    if (newVersion === null) {
      throw new AppError(
        'CONFLICT',
        409,
        'O documento foi alterado por outra pessoa. Recarregue antes de salvar.',
      );
    }
    return c.json({ id: row.id, version: newVersion });
  },
);

generatedRoutes.delete(
  '/:workspaceId/generated/:id',
  requireWorkspacePermission('delete'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const row = await load(fs, workspaceId, c.req.param('id'));
    await fs.commit([
      { op: 'delete', path: `${genPath(workspaceId)}/${row.id}` },
      auditWrite({
        userId: c.get('user').id,
        workspaceId,
        action: 'generated.deleted',
        targetType: 'generated_document',
        targetId: row.id,
      }),
    ]);
    return c.json({ deleted: true });
  },
);

/** Autoriza e conta uma exportação; o arquivo é gerado no navegador depois do "ok". */
generatedRoutes.post(
  '/:workspaceId/generated/:id/exports',
  requireWorkspacePermission('export'),
  async (c) => {
    const fs = requireFirestore(c.get('deps'));
    const { workspaceId } = c.get('member');
    const user = c.get('user');
    const input = await parseBody(c, exportSchema);
    const row = await load(fs, workspaceId, c.req.param('id'));
    const quotas = await loadQuotas(fs);
    const used = await usageAmount(fs, workspaceId, 'exports');
    if (used >= quotas.exportsPerMonth) {
      throw new AppError('QUOTA_EXCEEDED', 429, 'Limite mensal de exportações atingido.', {
        limit: quotas.exportsPerMonth,
      });
    }
    await fs.commit([
      usageIncrement(workspaceId, 'exports'),
      auditWrite({
        userId: user.id,
        workspaceId,
        action: 'generated.exported',
        targetType: 'generated_document',
        targetId: row.id,
        meta: { format: input.format },
      }),
    ]);
    return c.json({ ok: true, used: used + 1, limit: quotas.exportsPerMonth });
  },
);
