import { z } from 'zod';

/**
 * Versão vigente dos Termos de uso e da Política de privacidade (data da última mudança).
 * Ao trocar o texto de forma relevante, troque esta data: quem aceitou uma versão anterior
 * precisa aceitar de novo ao entrar.
 */
export const TERMS_VERSION = '2026-12-14';

/** Aceite explícito dos termos: o servidor só aceita a versão vigente. */
export const termsAcceptanceSchema = z.object({
  acceptTerms: z.literal(true),
  termsVersion: z.literal(TERMS_VERSION),
});
