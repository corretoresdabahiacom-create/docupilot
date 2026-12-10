/**
 * Índice de busca próprio (o Firestore não tem busca de texto). Cada página guarda `keys`: para
 * cada palavra única (minúscula, sem acento) os prefixos de 3 a 6 letras (palavras curtas entram
 * inteiras). Uma consulta `array-contains` numa chave traz as páginas candidatas; a conferência
 * exata (palavra inteira, prefixo no último termo) é feita na memória. Limite: 3000 chaves por
 * página (o Firestore aceita 40 000 entradas de índice por documento).
 */
const MAX_KEYS = 3000;
const WORD = /[\p{L}\p{N}]+/gu;

/** Minúsculas e sem acento, mantendo o comprimento do texto original. */
export function fold(s: string): string {
  let out = '';
  for (const ch of s) {
    const base = ch.normalize('NFD')[0] ?? ch;
    const lower = base.toLocaleLowerCase();
    out += lower.length === 1 ? lower : base;
  }
  return out;
}

export function wordsOf(text: string): string[] {
  return fold(text.normalize('NFC')).match(WORD) ?? [];
}

/** Chaves de índice de uma página inteira. */
export function searchKeys(text: string): string[] {
  const keys = new Set<string>();
  for (const w of new Set(wordsOf(text))) {
    if (w.length <= 3) keys.add(w);
    else for (let k = 3; k <= Math.min(w.length, 6); k++) keys.add(w.slice(0, k));
    if (keys.size >= MAX_KEYS) break;
  }
  return [...keys].slice(0, MAX_KEYS);
}

/** Chave a consultar para um termo da busca (o mais longo traz menos candidatas). */
export function queryKey(token: string): string {
  const w = fold(token);
  return w.length <= 3 ? w : w.slice(0, Math.min(w.length, 6));
}

/**
 * Confere uma página contra os termos: todos precisam aparecer; os anteriores ao último como
 * palavra inteira, o último como prefixo (mesma regra do tsquery antigo). Devolve quantas
 * palavras casaram (para ordenar), ou 0 se a página não serve.
 */
export function scorePage(text: string, tokens: string[]): number {
  const words = wordsOf(text);
  const want = tokens.map(fold);
  let score = 0;
  for (let i = 0; i < want.length; i++) {
    const t = want[i]!;
    const prefix = i === want.length - 1;
    const hits = words.filter((w) => (prefix ? w.startsWith(t) : w === t)).length;
    if (hits === 0) return 0;
    score += hits;
  }
  return score;
}
