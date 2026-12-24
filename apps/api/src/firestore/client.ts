import type { TokenProvider } from './auth';
import { decodeFields, encodeFields, encodeValue, type FsValue, type Plain } from './values';

export type Doc = { [k: string]: Plain };

export class FirestoreError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'FirestoreError';
  }
  get isNotFound() {
    return this.code === 'NOT_FOUND';
  }
  get isAlreadyExists() {
    return this.code === 'ALREADY_EXISTS';
  }
  get isAborted() {
    return this.code === 'ABORTED' || this.code === 'FAILED_PRECONDITION';
  }
}

export interface FirestoreOptions {
  projectId: string;
  tokenProvider: TokenProvider;
  /** Emulador: `http://127.0.0.1:8080`. Produção: omitido. */
  baseUrl?: string;
  fetchFn?: typeof fetch;
  databaseId?: string;
}

export type Op = '==' | '!=' | '<' | '<=' | '>' | '>=' | 'in' | 'array-contains';
export interface Query {
  where?: { field: string; op: Op; value: Plain }[];
  orderBy?: { field: string; dir?: 'asc' | 'desc' }[];
  limit?: number;
  /** Pula N documentos (o Firestore cobra a leitura dos pulados: use com limite baixo). */
  offset?: number;
  /** Consulta em grupo de coleções: todas as subcoleções com esse nome (exige índice de grupo em produção). */
  group?: boolean;
  /** Valores dos campos do `orderBy`, para paginar depois do último item da página anterior. */
  startAfter?: Plain[];
}

export type Write =
  | { op: 'set'; path: string; data: Doc }
  | { op: 'create'; path: string; data: Doc }
  /** Mescla campos de 1º nível num documento que já existe (falha se não existir). */
  | { op: 'update'; path: string; data: Doc }
  | { op: 'delete'; path: string }
  /** Soma atômica num campo numérico (cria o documento/campo se faltar). */
  | { op: 'increment'; path: string; field: string; by: number };

const OPS: Record<Op, string> = {
  '==': 'EQUAL',
  '!=': 'NOT_EQUAL',
  '<': 'LESS_THAN',
  '<=': 'LESS_THAN_OR_EQUAL',
  '>': 'GREATER_THAN',
  '>=': 'GREATER_THAN_OR_EQUAL',
  in: 'IN',
  'array-contains': 'ARRAY_CONTAINS',
};
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_BATCH = 500;

const SEGMENT_RE = /^[A-Za-z0-9_.:@+=-]{1,200}$/;
const field = (f: string) => {
  if (f !== '__name__' && !FIELD_RE.test(f)) throw new TypeError(`nome de campo inválido: ${f}`);
  return f;
};

export class Firestore {
  private readonly root: string;
  private readonly db: string;
  private readonly base: string;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly opts: FirestoreOptions) {
    this.db = `projects/${opts.projectId}/databases/${opts.databaseId ?? '(default)'}`;
    this.root = `${this.db}/documents`;
    this.base = `${opts.baseUrl ?? 'https://firestore.googleapis.com'}/v1`;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private name(path: string) {
    const segs = path.split('/');
    // Falha fechado: ids vindos da rede não podem virar outro caminho (`/`, `..`) nem query (`?`, `#`).
    if (segs.length % 2 !== 0 || segs.some((s) => !SEGMENT_RE.test(s) || s === '.' || s === '..'))
      throw new TypeError('caminho de documento inválido');
    return `${this.root}/${path}`;
  }

  private async call<T>(url: string, init: { method: string; body?: unknown }): Promise<T> {
    const res = await this.fetchFn(url, {
      method: init.method,
      headers: {
        authorization: `Bearer ${await this.opts.tokenProvider()}`,
        'content-type': 'application/json',
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await res.text();
    if (!res.ok) {
      let code = 'UNKNOWN';
      let msg = text.slice(0, 200);
      try {
        const e = (JSON.parse(text) as { error?: { status?: string; message?: string } }).error;
        code = e?.status ?? code;
        msg = e?.message ?? msg;
      } catch {
        /* corpo não é JSON */
      }
      throw new FirestoreError(res.status, code, msg);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async get(path: string, tx?: string): Promise<Doc | null> {
    if (tx) {
      // Dentro de transação a leitura vai por batchGet, com a transação no corpo.
      const rows = await this.call<{ found?: { fields?: Record<string, FsValue> } }[]>(
        `${this.base}/${this.db}/documents:batchGet`,
        { method: 'POST', body: { documents: [this.name(path)], transaction: tx } },
      );
      const found = rows.find((r) => r.found)?.found;
      return found ? decodeFields(found.fields ?? {}) : null;
    }
    try {
      const d = await this.call<{ fields?: Record<string, FsValue> }>(
        `${this.base}/${this.name(path)}`,
        { method: 'GET' },
      );
      return decodeFields(d.fields ?? {});
    } catch (e) {
      if (e instanceof FirestoreError && e.isNotFound) return null;
      throw e;
    }
  }

  private toWire(w: Write) {
    const name = this.name(w.path);
    switch (w.op) {
      case 'set':
        return { update: { name, fields: encodeFields(w.data) } };
      case 'create':
        return {
          update: { name, fields: encodeFields(w.data) },
          currentDocument: { exists: false },
        };
      case 'update':
        return {
          update: { name, fields: encodeFields(w.data) },
          updateMask: { fieldPaths: Object.keys(w.data).map(field) },
          currentDocument: { exists: true },
        };
      case 'delete':
        return { delete: name };
      case 'increment':
        return {
          update: { name, fields: {} },
          updateMask: { fieldPaths: [] },
          updateTransforms: [{ fieldPath: field(w.field), increment: encodeValue(w.by) }],
        };
    }
  }

  /** Grava vários documentos de forma atômica (tudo ou nada). Máx. 500 por chamada. */
  async commit(writes: Write[], tx?: string): Promise<void> {
    if (writes.length === 0) return;
    if (writes.length > MAX_BATCH) throw new RangeError(`lote acima de ${MAX_BATCH} escritas`);
    await this.call(`${this.base}/${this.db}/documents:commit`, {
      method: 'POST',
      body: { writes: writes.map((w) => this.toWire(w)), ...(tx ? { transaction: tx } : {}) },
    });
  }

  set = (path: string, data: Doc) => this.commit([{ op: 'set', path, data }]);
  create = (path: string, data: Doc) => this.commit([{ op: 'create', path, data }]);
  update = (path: string, data: Doc) => this.commit([{ op: 'update', path, data }]);
  delete = (path: string) => this.commit([{ op: 'delete', path }]);
  increment = (path: string, f: string, by: number) =>
    this.commit([{ op: 'increment', path, field: f, by }]);

  private filters(where: Query['where']) {
    return (where ?? []).map((w) => {
      // Igualdade com null só funciona como filtro unário (fieldFilter com nullValue não casa nada).
      if (w.value === null && (w.op === '==' || w.op === '!=')) {
        return {
          unaryFilter: {
            field: { fieldPath: field(w.field) },
            op: w.op === '==' ? 'IS_NULL' : 'IS_NOT_NULL',
          },
        };
      }
      return {
        fieldFilter: {
          field: { fieldPath: field(w.field) },
          op: OPS[w.op],
          value: encodeValue(w.value),
        },
      };
    });
  }

  private async aggregate(
    collectionPath: string,
    agg: Record<string, unknown>,
    where?: Query['where'],
    group = false,
  ): Promise<Record<string, FsValue> | undefined> {
    const segs = collectionPath.split('/');
    if (segs.length % 2 !== 1)
      throw new TypeError(`caminho de coleção inválido: ${collectionPath}`);
    const parent = segs.length === 1 || group ? this.root : this.name(segs.slice(0, -1).join('/'));
    const filters = this.filters(where);
    const rows = await this.call<{ result?: { aggregateFields?: Record<string, FsValue> } }[]>(
      `${this.base}/${parent}:runAggregationQuery`,
      {
        method: 'POST',
        body: {
          structuredAggregationQuery: {
            structuredQuery: {
              from: [
                { collectionId: segs[segs.length - 1], ...(group ? { allDescendants: true } : {}) },
              ],
              ...(filters.length === 1
                ? { where: filters[0] }
                : filters.length > 1
                  ? { where: { compositeFilter: { op: 'AND', filters } } }
                  : {}),
            },
            aggregations: [{ alias: 'n', ...agg }],
          },
        },
      },
    );
    return rows[0]?.result?.aggregateFields;
  }

  /** Contagem no servidor (agregação): custa ~1 leitura por 1000 entradas de índice, não 1 por documento. */
  async count(collectionPath: string, where?: Query['where'], group = false): Promise<number> {
    const f = await this.aggregate(collectionPath, { count: {} }, where, group);
    return Number((f?.n as { integerValue?: string } | undefined)?.integerValue ?? 0);
  }

  /** Soma de um campo numérico no servidor (agregação). */
  async sum(collectionPath: string, fieldName: string, where?: Query['where']): Promise<number> {
    const f = await this.aggregate(
      collectionPath,
      { sum: { field: { fieldPath: field(fieldName) } } },
      where,
    );
    const v = f?.n as { integerValue?: string; doubleValue?: number } | undefined;
    return Number(v?.integerValue ?? v?.doubleValue ?? 0);
  }

  async query(
    collectionPath: string,
    q: Query = {},
    tx?: string,
  ): Promise<{ id: string; path: string; data: Doc }[]> {
    const segs = collectionPath.split('/');
    if (segs.length % 2 !== 1)
      throw new TypeError(`caminho de coleção inválido: ${collectionPath}`);
    const collectionId = segs[segs.length - 1]!;
    const parent =
      segs.length === 1 || q.group ? this.root : this.name(segs.slice(0, -1).join('/'));
    const filters = this.filters(q.where);
    const orderBy = (q.orderBy ?? []).map((o) => ({
      field: { fieldPath: field(o.field) },
      direction: o.dir === 'desc' ? 'DESCENDING' : 'ASCENDING',
    }));
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId, ...(q.group ? { allDescendants: true } : {}) }],
      ...(filters.length === 1
        ? { where: filters[0] }
        : filters.length > 1
          ? { where: { compositeFilter: { op: 'AND', filters } } }
          : {}),
      ...(orderBy.length ? { orderBy } : {}),
      ...(q.limit ? { limit: q.limit } : {}),
      ...(q.offset ? { offset: q.offset } : {}),
      ...(q.startAfter
        ? { startAt: { values: q.startAfter.map(encodeValue), before: false } }
        : {}),
    };
    const rows = await this.call<
      { document?: { name: string; fields?: Record<string, FsValue> } }[]
    >(`${this.base}/${parent}:runQuery`, {
      method: 'POST',
      body: { structuredQuery, ...(tx ? { transaction: tx } : {}) },
    });
    return rows
      .filter((r) => r.document)
      .map((r) => ({
        id: r.document!.name.split('/').pop()!,
        path: r.document!.name.slice(this.root.length + 1),
        data: decodeFields(r.document!.fields ?? {}),
      }));
  }

  /**
   * Transação de leitura-e-escrita com repetição em caso de conflito. `fn` pode rodar mais de uma
   * vez: não faça efeitos externos dentro dela. Leituras via `tx.get`/`tx.query`; escritas por `tx.write`.
   */
  async transaction<T>(
    fn: (tx: {
      get: (path: string) => Promise<Doc | null>;
      query: (c: string, q?: Query) => Promise<{ id: string; path: string; data: Doc }[]>;
      write: (w: Write) => void;
    }) => Promise<T>,
    attempts = 8,
  ): Promise<T> {
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      const { transaction } = await this.call<{ transaction: string }>(
        `${this.base}/${this.db}/documents:beginTransaction`,
        { method: 'POST', body: { options: { readWrite: {} } } },
      );
      const writes: Write[] = [];
      try {
        const result = await fn({
          get: (p) => this.get(p, transaction),
          query: (c, q) => this.query(c, q, transaction),
          write: (w) => void writes.push(w),
        });
        if (writes.length === 0) {
          // Sem escritas não há o que gravar, mas a transação precisa ser encerrada: senão ela
          // segura os bloqueios de leitura até expirar e trava quem tenta gravar nesses documentos.
          await this.call(`${this.base}/${this.db}/documents:rollback`, {
            method: 'POST',
            body: { transaction },
          }).catch(() => undefined);
          return result;
        }
        await this.commit(writes, transaction);
        return result;
      } catch (e) {
        last = e;
        await this.call(`${this.base}/${this.db}/documents:rollback`, {
          method: 'POST',
          body: { transaction },
        }).catch(() => undefined);
        if (!(e instanceof FirestoreError && e.isAborted)) throw e;
        // espera aleatória crescente: evita que as transações em conflito colidam de novo juntas
        await new Promise((r) => setTimeout(r, Math.random() * 50 * 2 ** i));
      }
    }
    throw last;
  }
}
