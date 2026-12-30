// Runs the real Blob library against a fake store whose downloads carry a weakened ETag.
import assert from 'node:assert/strict';
import { test } from 'node:test';

Object.assign(process.env, { VAULT_SECRET: 's'.repeat(64), BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_store123_secret', VERCEL_BLOB_RETRIES: '0' });
delete process.env.VAULT_DEV_DIR;

let saved = null;
let version = 0;
const error = (status, code) => Response.json({ error: { code, message: code } }, { status });
const meta = () => Response.json({ url: 'https://store123.private.blob.vercel-storage.com/vault/state', downloadUrl: 'https://x.test/', pathname: 'vault/state', contentType: 'application/octet-stream', contentDisposition: '', cacheControl: '', size: 1, uploadedAt: new Date().toISOString(), etag: `"v${version}"` });

globalThis.fetch = async (input, init = {}) => {
  const req = new Request(input, { ...init, duplex: 'half' });
  if (new URL(req.url).hostname !== 'vercel.com') {
    return saved ? new Response(saved, { headers: { etag: `W/"v${version}"` } }) : new Response(null, { status: 404 });
  }
  if (req.method === 'GET') return saved ? meta() : error(404, 'not_found');
  if (saved && req.headers.get('x-if-match') !== `"v${version}"`) return error(412, 'precondition_failed');
  saved = Buffer.from(await req.arrayBuffer());
  version++;
  return meta();
};

test('the state can be updated again after the first save', async () => {
  const { readState, updateState } = await import('../api/_vault/store.js');
  await updateState((s) => { s.items.push({ id: '1' }); });
  await updateState((s) => { s.items.push({ id: '2' }); });
  assert.deepEqual((await readState()).items.map((i) => i.id), ['1', '2']);
  assert.equal(version, 2);
});
