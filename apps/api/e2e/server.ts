/**
 * Servidor de desenvolvimento para o teste de fumaça no navegador (apps/web/e2e/smoke.mjs).
 * NÃO é o Worker de produção: roda a mesma API (Hono) em Node, com o EMULADOR do Firestore
 * (FIRESTORE_EMULATOR_HOST) e armazenamento em memória exposto em /__storage, no mesmo domínio do
 * front já compilado (apps/web/dist). Serve só para exercitar o fluxo completo localmente.
 * Suba com: npx firebase-tools emulators:exec --only firestore --project demo-docupilot "<comando>".
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { createApp } from '../src/app';
import { emulatorTokenProvider } from '../src/firestore/auth';
import { Firestore } from '../src/firestore/client';
import { findUserByEmail } from '../src/store/identity';
import { MemoryStorage } from '../src/storage/memory';

const PORT = Number(process.env.PORT ?? 8799);
const ORIGIN = `http://localhost:${PORT}`;
const ROOT = new URL('../../..', import.meta.url).pathname;
const DIST = join(ROOT, 'apps/web/dist');

class HttpMemoryStorage extends MemoryStorage {
  override async createUploadUrl(input: { key: string; contentType: string }) {
    return {
      url: `${ORIGIN}/__storage/${input.key}`,
      method: 'PUT' as const,
      headers: { 'content-type': input.contentType },
    };
  }
  override async createDownloadUrl(key: string) {
    return `${ORIGIN}/__storage/${key}`;
  }
}

const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host) throw new Error('FIRESTORE_EMULATOR_HOST não definido (use emulators:exec).');
const fs = new Firestore({
  projectId: `demo-e2e${Date.now()}`,
  baseUrl: `http://${host}`,
  tokenProvider: emulatorTokenProvider,
});
const storage = new HttpMemoryStorage();
const app = createApp({
  fs,
  storage,
  config: {
    environment: 'development',
    allowedOrigins: [ORIGIN],
    pbkdf2Iterations: 1000,
    // Chave só deste teste (não é segredo de produção).
    piiKey: Buffer.alloc(32, 7).toString('base64'),
  },
});

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

async function readBody(req: import('node:http').IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', ORIGIN);
    if (url.pathname.startsWith('/__storage/')) {
      const key = decodeURIComponent(url.pathname.slice('/__storage/'.length));
      if (req.method === 'PUT') {
        storage.put(key, new Uint8Array(await readBody(req)));
        res.writeHead(200).end();
      } else {
        const obj = storage.objects.get(key);
        if (!obj) return void res.writeHead(404).end();
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(Buffer.from(obj));
      }
      return;
    }
    // SÓ neste servidor de teste: promove um usuário a administrador (em produção isso é feito
    // direto no documento do usuário, não há rota para virar admin).
    if (url.pathname === '/__e2e/promote') {
      const user = await findUserByEmail(fs, url.searchParams.get('email') ?? '');
      if (!user) return void res.writeHead(404).end();
      await fs.update(`users/${user.id}`, { isPlatformAdmin: true });
      return void res.writeHead(204).end();
    }
    if (url.pathname.startsWith('/api/')) {
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
      }
      const response = await app.fetch(
        new Request(url, {
          method: req.method,
          headers,
          body: body ? new Uint8Array(body) : undefined,
        }),
      );
      const out: Record<string, string | string[]> = {};
      response.headers.forEach((v, k) => (out[k] = v));
      const cookies = response.headers.getSetCookie();
      if (cookies.length) out['set-cookie'] = cookies;
      res.writeHead(response.status, out).end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    // Front estático com fallback de SPA.
    const safe = normalize(url.pathname).replace(/^(\.\.[/\\])+/, '');
    let file = join(DIST, safe);
    let data: Buffer;
    try {
      data = await readFile(file);
    } catch {
      file = join(DIST, 'index.html');
      data = await readFile(file);
    }
    res
      .writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' })
      .end(data);
  } catch (err) {
    console.error('e2e server error', err);
    res.writeHead(500).end('error');
  }
}).listen(PORT, () => console.log(`e2e server on ${ORIGIN}`));
