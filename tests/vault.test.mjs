import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const ORIGIN = 'http://localhost:3999';
const dir = await mkdtemp(join(tmpdir(), 'vault-'));
Object.assign(process.env, { VAULT_DEV_DIR: dir, VAULT_ORIGIN: ORIGIN, VAULT_SECRET: 's'.repeat(64), VAULT_SETUP_CODE: 'c'.repeat(32) });
delete process.env.VERCEL;
const { GET, POST } = await import('../api/vault.js');
const { sign } = await import('../api/_vault/crypto.js');
const { readChunk, readState, updateState, writeChunk } = await import('../api/_vault/store.js');
after(() => rm(dir, { recursive: true }));

const call = (method, action, { body, cookie = '', origin = ORIGIN } = {}) =>
  (method === 'GET' ? GET : POST)(new Request(`${ORIGIN}/api/vault?action=${action}`, {
    method, headers: { origin, cookie }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
  }));
const session = (extra = {}) =>
  `__Host-vault=${sign({ kind: 'session', passkeyId: 'pk', start: Date.now(), exp: Date.now() + 60_000, ...extra })}`;

await updateState((s) => { s.passkeys.push({ id: 'pk', name: 'Test', counter: 0, publicKey: 'AA', createdAt: 1 }); });

test('every private action refuses a visitor without a session', async () => {
  for (const [m, a] of [['GET', 'items'], ['GET', 'chunk'], ['POST', 'save-note'], ['POST', 'start-file'], ['POST', 'chunk'], ['POST', 'finish-file'], ['POST', 'delete'], ['POST', 'delete-passkey']]) {
    assert.equal((await call(m, a)).status, 401, a);
  }
});

test('forged, expired, revoked and wrong-kind sessions are refused', async () => {
  const good = session();
  assert.equal((await call('GET', 'items', { cookie: good })).status, 200);
  const bad = [
    good.slice(0, -2) + 'xx',
    session({ exp: Date.now() - 1 }),
    session({ passkeyId: 'gone' }),
    session({ kind: 'login' }),
  ];
  for (const cookie of bad) assert.equal((await call('GET', 'items', { cookie })).status, 401);
});

test('other websites cannot send requests', async () => {
  assert.equal((await call('POST', 'save-note', { cookie: session(), origin: 'https://evil.example', body: { title: 'x', body: 'x' } })).status, 403);
});

test('a passkey cannot be registered without a valid, unused setup code', async () => {
  assert.equal((await call('POST', 'register-options')).status, 403);
  assert.equal((await call('POST', 'register-options', { body: { code: 'wrong' } })).status, 403);
  assert.equal((await call('POST', 'register-options', { body: { code: 'c'.repeat(32) } })).status, 200);
  const { sha256 } = await import('../api/_vault/crypto.js');
  await updateState((s) => { s.usedCodes.push(sha256('c'.repeat(32))); });
  assert.equal((await call('POST', 'register-options', { body: { code: 'c'.repeat(32) } })).status, 403);
});

test('the last passkey cannot be removed', async () => {
  assert.equal((await call('POST', 'delete-passkey', { cookie: session(), body: { id: 'pk' } })).status, 400);
});

test('stored data is unreadable without the secret', async () => {
  await call('POST', 'save-note', { cookie: session(), body: { title: 'Bank', body: 'PLAINTEXT-MARKER' } });
  assert.ok((await readState()).items.some((i) => i.body === 'PLAINTEXT-MARKER'));
  assert.ok(!(await readFile(join(dir, 'vault/state'))).includes('PLAINTEXT-MARKER'));
  await writeChunk('f', 0, Buffer.from('PLAINTEXT-MARKER'));
  assert.equal((await readChunk('f', 0)).toString(), 'PLAINTEXT-MARKER');
  assert.ok(!(await readFile(join(dir, 'vault/files/f/0'))).includes('PLAINTEXT-MARKER'));
});
