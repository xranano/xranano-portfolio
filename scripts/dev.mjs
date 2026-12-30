// Local preview: node scripts/dev.mjs, then open http://localhost:3000/vault
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = Number(process.env.PORT || 3000);
const dir = process.env.VAULT_DEV_DIR || join(root, '.vault-dev');
await mkdir(dir, { recursive: true });
const keys = join(dir, 'keys.json');
if (!existsSync(keys)) {
  await writeFile(keys, JSON.stringify({ VAULT_SECRET: randomBytes(32).toString('hex'), VAULT_SETUP_CODE: randomBytes(16).toString('hex') }), { mode: 0o600 });
}
Object.assign(process.env, JSON.parse(await readFile(keys, 'utf8')), { VAULT_DEV_DIR: dir, VAULT_ORIGIN: `http://localhost:${port}` });
const api = await import('../api/vault.js');
const { headers } = JSON.parse(await readFile(join(root, 'vercel.json'), 'utf8'));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.webm': 'video/webm', '.jpg': 'image/jpeg', '.pdf': 'application/pdf' };

createServer(async (req, res) => {
  const url = new URL(req.url, process.env.VAULT_ORIGIN);
  if (url.pathname === '/api/vault') {
    const parts = [];
    for await (const p of req) parts.push(p);
    const r = await api[req.method](new Request(url, { method: req.method, headers: req.headers, body: parts.length ? Buffer.concat(parts) : undefined }));
    res.writeHead(r.status, { ...Object.fromEntries(r.headers), 'set-cookie': r.headers.getSetCookie() });
    return res.end(Buffer.from(await r.arrayBuffer()));
  }
  const path = normalize(decodeURIComponent(url.pathname));
  let file = join(root, path);
  if (/(^|\/)\./.test(path)) { res.writeHead(404); return res.end(); }
  if ((await stat(file).catch(() => null))?.isDirectory()) file = join(file, 'index.html');
  const data = await readFile(file).catch(() => null);
  if (!data) { res.writeHead(404); return res.end('Not found'); }
  if (path.startsWith('/vault')) for (const h of headers[0].headers) res.setHeader(h.key, h.value);
  res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' });
  res.end(data);
}).listen(port, '127.0.0.1', () => {
  console.log(`http://localhost:${port}/vault  (setup code: ${process.env.VAULT_SETUP_CODE})`);
});
