import { z } from 'zod';
import { CANDIDATE_RULES, MAX_CANDIDATES, MAX_FIELD_OCCURRENCES } from './extraction';
import { ALLOWED_MIME_TYPES } from './files';
import { ASSIGNABLE_ROLES } from './roles';
import { MAX_CHARS_PER_PAGE, MAX_PAGES_PER_DOCUMENT, MAX_PAGES_PER_REQUEST } from './quotas';

export const emailSchema = z.string().trim().toLowerCase().email().max(254);

/** Mínimo de 12 caracteres, sem exigir composição (orientação NIST). */
const COMMON_PASSWORDS = new Set([
  'password1234',
  'password12345',
  'passw0rd1234',
  '123456789012',
  '1234567890123',
  '012345678901',
  'qwertyuiop12',
  'qwertyuiopas',
  'qwerty123456',
  '1q2w3e4r5t6y',
  'abcdefghijkl',
  'iloveyou1234',
  'senha1234567',
  'senha123456',
  'minhasenha123',
  'brasil123456',
  'mudar1234567',
  'administrator',
]);
/** Recusa senhas triviais: lista curta de comuns, poucos caracteres distintos ou só dígitos em sequência. */
const notTrivial = (pw: string) => !COMMON_PASSWORDS.has(pw.toLowerCase()) && new Set(pw).size >= 5;
export const passwordSchema = z
  .string()
  .min(12)
  .max(200)
  .refine(notTrivial, { message: 'Senha comum demais.' });

export const registerSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  displayName: z.string().trim().min(1).max(100),
  turnstileToken: z.string().min(1).optional(),
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(200),
  turnstileToken: z.string().min(1).optional(),
});

export const uploadRequestSchema = z.object({
  workspaceId: z.string().min(1),
  folderId: z.string().min(1).nullable().optional(),
  fileName: z.string().trim().min(1).max(255),
  mime: z.enum(ALLOWED_MIME_TYPES),
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** Quando presente, o envio vira uma nova versão deste documento. */
  documentId: z.string().min(1).optional(),
  /** Permite enviar mesmo que o mesmo SHA-256 já exista no workspace. */
  allowDuplicate: z.boolean().optional(),
  turnstileToken: z.string().min(1).optional(),
});

export const uploadPrecheckSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  folderId: z.string().min(1).nullable().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

/** Nome de pasta sem barras nem caracteres de controle. */
function isValidFolderName(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || ch === '/' || ch === '\\') return false;
  }
  return true;
}
export const folderNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(isValidFolderName, 'invalid');
export const folderCreateSchema = z.object({
  name: folderNameSchema,
  parentId: z.string().min(1).nullable().optional(),
});
export const folderUpdateSchema = z
  .object({ name: folderNameSchema.optional(), parentId: z.string().min(1).nullable().optional() })
  .refine((v) => v.name !== undefined || v.parentId !== undefined, 'empty');

export const documentPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(255).optional(),
    folderId: z.string().min(1).nullable().optional(),
  })
  .refine((v) => v.name !== undefined || v.folderId !== undefined, 'empty');

export const EXTRACTORS = ['client', 'client_ocr'] as const;
export const PAGE_KINDS = ['page', 'section'] as const;

export const pagesUploadSchema = z.object({
  pages: z
    .array(
      z.object({
        pageNumber: z.number().int().min(1).max(MAX_PAGES_PER_DOCUMENT),
        text: z.string().max(MAX_CHARS_PER_PAGE),
      }),
    )
    .min(1)
    .max(MAX_PAGES_PER_REQUEST),
  extractedBy: z.enum(EXTRACTORS),
});

export const extractionCompleteSchema = z.object({
  status: z.enum(['extracted', 'needs_ocr', 'extraction_failed']),
  pageCount: z.number().int().min(0).max(MAX_PAGES_PER_DOCUMENT).optional(),
  pageKind: z.enum(PAGE_KINDS).default('page'),
  extractedBy: z.enum(EXTRACTORS).default('client'),
  language: z.string().max(16).optional(),
});

export const searchQuerySchema = z.object({
  q: z.string().trim().min(2).max(200),
  folderId: z.string().min(1).optional(),
  /** Restringe a busca a um documento ("Busca no documento"). */
  documentId: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).max(1000).default(0),
});

const pageNo = z.number().int().min(1).max(MAX_PAGES_PER_DOCUMENT);

/** Resultado da análise feita no navegador; o servidor reconfere cada item contra o texto. */
export const analysisSchema = z.object({
  language: z.enum(['pt', 'en', 'es', 'und']),
  simhash: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .nullable()
    .optional(),
  fields: z
    .array(
      z.object({
        pattern_id: z.string().min(1).max(40),
        page_number: pageNo,
        span_start: z.number().int().min(0),
        span_end: z.number().int().min(1),
        raw_value: z.string().min(1).max(400),
      }),
    )
    .max(MAX_FIELD_OCCURRENCES),
  candidates: z
    .array(
      z.object({
        rule: z.enum(CANDIDATE_RULES),
        page_number: pageNo,
        start: z.number().int().min(0),
        end: z.number().int().min(1),
        raw: z.string().min(1).max(200),
        key: z.string().max(8).optional(),
      }),
    )
    .max(MAX_CANDIDATES),
  acroform: z
    .array(
      z.object({
        pageNumber: pageNo,
        name: z.string().min(1).max(200),
        required: z.boolean(),
        filled: z.boolean(),
      }),
    )
    .max(200)
    .default([]),
  truncated: z
    .object({
      fields: z.number().int().min(0).max(1_000_000),
      candidates: z.number().int().min(0).max(1_000_000),
    })
    .optional(),
});
export type AnalysisInput = z.infer<typeof analysisSchema>;

export const CONSENT_PURPOSES = ['browser_ocr', 'pii_profile'] as const;
export const consentSchema = z.object({ purpose: z.enum(CONSENT_PURPOSES) });

export const uploadCompleteSchema = z.object({
  uploadId: z.string().min(1),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type UploadRequestInput = z.infer<typeof uploadRequestSchema>;

// ---------- Fase 7: empresas, convites, pastas compartilhadas ----------
export const organizationCreateSchema = z.object({
  name: z.string().trim().min(1).max(100),
  workspaceName: z.string().trim().min(1).max(100).optional(),
});

export const workspaceCreateSchema = z.object({ name: z.string().trim().min(1).max(100) });

export const inviteCreateSchema = z.object({
  role: z.enum(ASSIGNABLE_ROLES),
  /** Validade do link, em horas (1 hora a 30 dias). Padrão: 72 h. */
  expiresInHours: z.number().int().min(1).max(720).default(72),
});

export const inviteAcceptSchema = z.object({ token: z.string().min(20).max(200) });

export const memberUpdateSchema = z
  .object({
    role: z.enum(ASSIGNABLE_ROLES).optional(),
    /** Cota de armazenamento do membro em bytes; `null` volta ao padrão. */
    quotaBytes: z
      .number()
      .int()
      .min(0)
      .max(1024 ** 4)
      .nullable()
      .optional(),
  })
  .refine((v) => v.role !== undefined || v.quotaBytes !== undefined, {
    message: 'Informe papel ou cota.',
  });

export const folderRestrictSchema = z.object({ restricted: z.boolean() });
export const folderGrantSchema = z.object({ access: z.enum(['view', 'edit']) });

// ---------- Fase 8: denúncias e administração ----------
export const REPORT_GRACE_HOURS = 72;

export const reportCreateSchema = z.object({
  targetType: z.enum(['document', 'shared_link', 'other']),
  /** Identificador do conteúdo denunciado (id do documento, token do link ou descrição). */
  targetRef: z.string().trim().min(1).max(300),
  reason: z.string().trim().min(10).max(2000),
  turnstileToken: z.string().min(1).optional(),
});

export const reportRemoveSchema = z
  .object({
    urgent: z.boolean().default(false),
    /** Obrigatória na remoção urgente (sem aviso prévio ao proprietário). */
    urgentReason: z.string().trim().min(10).max(500).optional(),
  })
  .refine((v) => !v.urgent || Boolean(v.urgentReason), {
    message: 'Informe o motivo da urgência.',
  });

export const adminUserStatusSchema = z.object({ status: z.enum(['active', 'suspended']) });
export const adminFlagSchema = z.object({ enabled: z.boolean() });
export const adminQuotaSchema = z.object({
  value: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
