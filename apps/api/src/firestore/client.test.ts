import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { serviceAccountTokenProvider, signJwt } from './auth';
import { Firestore, FirestoreError } from './client';
import { emulatorTokenProvider } from './auth';
import { decodeValue, encodeValue } from './values';

const HOST = process.env.FIRESTORE_EMULATOR_HOST;
const emu = describe.skipIf(!HOST);

describe('valores', () => {
  it('ida e volta, incluindo bytes, inteiros grandes e aninhados', () => {
    const v = {
      a: 1,
      b: 1.5,
      c: 'x',
      d: true,
      e: null,
      f: [1, 'a'],
      g: { h: new Uint8Array([1, 2]) },
    };
    expect(decodeValue(encodeValue(v))).toEqual(v);
    expect(encodeValue(2 ** 40)).toEqual({ integerValue: String(2 ** 40) });
    expect(() => encodeValue(NaN)).toThrow();
  });
});

describe('service account', () => {
  it('assina um JWT RS256 verificável e reaproveita o token em cache', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const sa = {
      client_email: 'x@y.iam.gserviceaccount.com',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    };
    const jwt = await signJwt(sa, 1000, 'scope');
    const [h, c, s] = jwt.split('.') as [string, string, string];
    const { createVerify } = await import('node:crypto');
    const ok = createVerify('RSA-SHA256')
      .update(`${h}.${c}`)
      .verify(publicKey, Buffer.from(s, 'base64url'));
    expect(ok).toBe(true);
    expect(JSON.parse(Buffer.from(c, 'base64url').toString())).toMatchObject({
      iss: sa.client_email,
      scope: 'scope',
      exp: 4600,
    });
    let calls = 0;
    const fake = (async () => {
      calls++;
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
    }) as typeof fetch;
    let t = 0;
    const p = serviceAccountTokenProvider(sa, fake, () => t);
    expect(await p()).toBe('tok');
    t = 1000;
    expect(await p()).toBe('tok');
    expect(calls).toBe(1);
    t = 3_600_000;
    await p();
    expect(calls).toBe(2);
  });
});

emu('Firestore (emulador)', () => {
  const fs = new Firestore({
    projectId: 'demo-docupilot',
    baseUrl: `http://${HOST}`,
    tokenProvider: emulatorTokenProvider,
  });
  const col = `t${Date.now()}`;

  it('set/get/update/delete e inexistente = null', async () => {
    expect(await fs.get(`${col}/a`)).toBeNull();
    await fs.set(`${col}/a`, { n: 1, nome: 'x' });
    expect(await fs.get(`${col}/a`)).toEqual({ n: 1, nome: 'x' });
    await fs.update(`${col}/a`, { n: 2 });
    expect(await fs.get(`${col}/a`)).toEqual({ n: 2, nome: 'x' });
    await fs.delete(`${col}/a`);
    expect(await fs.get(`${col}/a`)).toBeNull();
  });

  it('create falha se já existe; update falha se não existe', async () => {
    await fs.create(`${col}/c`, { v: 1 });
    await expect(fs.create(`${col}/c`, { v: 2 })).rejects.toMatchObject({ isAlreadyExists: true });
    await expect(fs.update(`${col}/zzz`, { v: 1 })).rejects.toBeInstanceOf(FirestoreError);
  });

  it('lote é atômico: uma escrita inválida desfaz as outras', async () => {
    await expect(
      fs.commit([
        { op: 'set', path: `${col}/b1`, data: { v: 1 } },
        { op: 'update', path: `${col}/nao-existe`, data: { v: 1 } },
      ]),
    ).rejects.toBeInstanceOf(FirestoreError);
    expect(await fs.get(`${col}/b1`)).toBeNull();
  });

  it('increment é atômico sob concorrência', async () => {
    await Promise.all(Array.from({ length: 20 }, () => fs.increment(`${col}/ctr`, 'n', 1)));
    expect((await fs.get(`${col}/ctr`))!.n).toBe(20);
  });

  it('consulta com filtro, ordenação, limite e paginação', async () => {
    const q = `${col}/ws1/docs`;
    for (let i = 1; i <= 5; i++) await fs.set(`${q}/d${i}`, { i, tipo: i % 2 ? 'a' : 'b' });
    const odd = await fs.query(q, {
      where: [{ field: 'tipo', op: '==', value: 'a' }],
      orderBy: [{ field: 'i' }],
    });
    expect(odd.map((r) => r.id)).toEqual(['d1', 'd3', 'd5']);
    const p1 = await fs.query(q, { orderBy: [{ field: 'i', dir: 'desc' }], limit: 2 });
    expect(p1.map((r) => r.data.i)).toEqual([5, 4]);
    const p2 = await fs.query(q, {
      orderBy: [{ field: 'i', dir: 'desc' }],
      limit: 2,
      startAfter: [4],
    });
    expect(p2.map((r) => r.data.i)).toEqual([3, 2]);
  });

  it('transação repete em conflito e não perde incrementos', async () => {
    await fs.set(`${col}/tx`, { saldo: 0 });
    await Promise.all(
      Array.from({ length: 8 }, () =>
        fs.transaction(async (tx) => {
          const d = await tx.get(`${col}/tx`);
          tx.write({ op: 'update', path: `${col}/tx`, data: { saldo: (d!.saldo as number) + 1 } });
        }),
      ),
    );
    expect((await fs.get(`${col}/tx`))!.saldo).toBe(8);
  }, 30_000);

  it('null, contagem, offset e grupo de coleções', async () => {
    const base = `${col}n`;
    await fs.commit([
      { op: 'set', path: `${base}/a/itens/1`, data: { lido: null, n: 1 } },
      { op: 'set', path: `${base}/a/itens/2`, data: { lido: 5, n: 2 } },
      { op: 'set', path: `${base}/b/itens/3`, data: { lido: null, n: 3 } },
    ]);
    const nulos = await fs.query(`${base}/a/itens`, {
      where: [{ field: 'lido', op: '==', value: null }],
    });
    expect(nulos.map((r) => r.id)).toEqual(['1']);
    expect(await fs.count(`${base}/a/itens`)).toBe(2);
    expect(await fs.count(`${base}/a/itens`, [{ field: 'lido', op: '==', value: null }])).toBe(1);
    expect(await fs.count(`${base}/a/itens`, [{ field: 'lido', op: '!=', value: null }])).toBe(1);
    const paged = await fs.query(`${base}/a/itens`, {
      orderBy: [{ field: 'n' }],
      offset: 1,
      limit: 1,
    });
    expect(paged.map((r) => r.id)).toEqual(['2']);
    // grupo: acha os "itens" de qualquer pai e devolve o caminho completo
    const grupo = await fs.query('itens', {
      group: true,
      where: [
        { field: 'lido', op: '==', value: null },
        { field: 'n', op: '>=', value: 1 },
      ],
    });
    expect(
      grupo
        .map((r) => r.path)
        .filter((p) => p.startsWith(base))
        .sort(),
    ).toEqual([`${base}/a/itens/1`, `${base}/b/itens/3`]);
    expect(
      await fs.count('itens', [{ field: 'n', op: '>=', value: 1 }], true),
    ).toBeGreaterThanOrEqual(3);
  });

  it('rejeita nome de campo inválido (evita injeção de caminho)', async () => {
    await expect(fs.query(col, { where: [{ field: 'a.b', op: '==', value: 1 }] })).rejects.toThrow(
      /inválido/,
    );
  });
});
