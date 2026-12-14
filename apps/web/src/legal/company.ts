/**
 * Dados de quem oferece o DocuPilot, usados no rodapé e nas páginas legais.
 *
 * PREENCHA ANTES DE PUBLICAR: troque cada marcador entre colchetes pelo dado real da empresa.
 * Enquanto houver marcador, as páginas mostram um aviso de rascunho (ver `hasPlaceholders`).
 * Os textos legais são rascunhos e precisam de revisão de advogado antes do lançamento.
 */
export const COMPANY = {
  /** Nome do produto, como aparece para o usuário. */
  productName: 'DocuPilot',
  /** Razão social registrada no CNPJ. */
  legalName: '[RAZÃO SOCIAL]',
  /** CNPJ no formato 00.000.000/0000-00. */
  cnpj: '[CNPJ]',
  /** Endereço completo da sede (rua, número, bairro, cidade, UF, CEP). */
  address: '[ENDEREÇO COMPLETO]',
  /** E-mail de atendimento geral. */
  contactEmail: '[E-MAIL DE CONTATO]',
  /** Encarregado pelo tratamento de dados pessoais (DPO), exigido pela LGPD, art. 41. */
  dpoName: '[NOME DO ENCARREGADO]',
  /** E-mail do encarregado para pedidos do titular (acesso, correção, exclusão etc.). */
  dpoEmail: '[E-MAIL DO ENCARREGADO]',
  /** Comarca do foro escolhido nos Termos de uso. */
  forum: '[CIDADE/UF DO FORO]',
} as const;

/** Verdadeiro enquanto algum dado da empresa ainda for um marcador. */
export const hasPlaceholders = Object.values(COMPANY).some((v) => /^\[.*\]$/.test(v));

/** Link `mailto:` só quando o e-mail já foi preenchido. */
export function mailHref(email: string): string | undefined {
  return /^\[.*\]$/.test(email) ? undefined : `mailto:${email}`;
}
