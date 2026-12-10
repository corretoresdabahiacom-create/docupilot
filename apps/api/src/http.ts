import type { Context } from 'hono';
import type { ZodType, output } from 'zod';
import { AppError } from './errors';
import type { AppVariables } from './types';

export async function parseBody<S extends ZodType>(
  c: Context<{ Variables: AppVariables }>,
  schema: S,
): Promise<output<S>> {
  const raw = await c.req.json().catch(() => null);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    // Só caminhos e códigos: nunca ecoa valores recebidos (podem ser sensíveis).
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(corpo)'))];
    throw new AppError('VALIDATION_ERROR', 400, `Dados inválidos: ${fields.join(', ')}.`);
  }
  return parsed.data;
}

export function clientIp(c: Context): string | null {
  return c.req.header('cf-connecting-ip') ?? null;
}
