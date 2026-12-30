import { BlobNotFoundError, BlobPreconditionFailedError, del, get, head, put } from '@vercel/blob';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { decrypt, encrypt } from './crypto.js';

const STATE = 'vault/state';
const EMPTY = { passkeys: [], items: [], usedCodes: [], usedChallenges: [] };

class Conflict extends Error { name = 'StorageConflict'; }

const blobStore = {
  async read(path) {
    // The download's own ETag can be weakened in transit (W/"…") and then never matches on write.
    // Asking for it first is safe: if the data changes in between, the write is refused and retried.
    let etag;
    try {
      ({ etag } = await head(path));
    } catch (e) {
      if (e instanceof BlobNotFoundError) return null;
      throw e;
    }
    const r = await get(path, { access: 'private', useCache: false });
    if (!r) throw new Error('Stored data could not be read');
    return { data: Buffer.from(await new Response(r.stream).arrayBuffer()), etag };
  },
  async write(path, data, etag) {
    const opts = { access: 'private', contentType: 'application/octet-stream', addRandomSuffix: false };
    try {
      await put(path, data, etag ? { ...opts, ifMatch: etag } : { ...opts, allowOverwrite: false });
    } catch (e) {
      if (e instanceof BlobPreconditionFailedError || /already exists/i.test(e.message)) throw new Conflict();
      throw e;
    }
  },
  remove: (paths) => del(paths),
};

// Local development only: files in a folder, never used on Vercel.
const diskStore = (dir) => {
  const etagOf = (d) => createHash('sha256').update(d).digest('hex');
  const read = async (path) => {
    try {
      const data = await readFile(join(dir, path));
      return { data, etag: etagOf(data) };
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  };
  return {
    read,
    async write(path, data, etag) {
      if ((await read(path))?.etag !== etag) throw new Conflict();
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), data);
    },
    remove: (paths) => Promise.all(paths.map((p) => rm(join(dir, p), { force: true }))),
  };
};

const backend = () =>
  process.env.VAULT_DEV_DIR && !process.env.VERCEL ? diskStore(process.env.VAULT_DEV_DIR) : blobStore;

async function load() {
  const r = await backend().read(STATE);
  if (!r) return { state: structuredClone(EMPTY), etag: undefined };
  return { state: JSON.parse(decrypt(r.data, STATE).toString()), etag: r.etag };
}

export const readState = async () => (await load()).state;

// Re-reads and re-applies the change if another request wrote in between.
export async function updateState(change) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const { state, etag } = await load();
    const result = change(state);
    try {
      await backend().write(STATE, encrypt(Buffer.from(JSON.stringify(state)), STATE), etag);
      return result;
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      await new Promise((r) => setTimeout(r, 40 * 2 ** attempt * (1 + Math.random())));
    }
  }
  throw new Conflict('Could not save: the stored version never matched');
}

const chunkPath = (id, n) => `vault/files/${id}/${n}`;

export async function writeChunk(id, n, data) {
  const path = chunkPath(id, n);
  const old = await backend().read(path); // present only when an upload is retried
  await backend().write(path, encrypt(data, path), old?.etag);
}

export async function readChunk(id, n) {
  const path = chunkPath(id, n);
  const r = await backend().read(path);
  return r && decrypt(r.data, path);
}

export const removeChunks = (id, count) =>
  backend().remove(Array.from({ length: count }, (_, n) => chunkPath(id, n)));
