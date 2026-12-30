import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { randomUUID } from 'node:crypto';
import { safeEqual, sha256, sign, unsign } from './_vault/crypto.js';
import { readChunk, readState, removeChunks, updateState, writeChunk } from './_vault/store.js';

const ORIGIN = process.env.VAULT_ORIGIN || 'https://xranano-portfolio.vercel.app';
const RP_ID = new URL(ORIGIN).hostname;
const SESSION = '__Host-vault';
const CHALLENGE = '__Host-vault-challenge';
const MINUTE = 60_000;
const IDLE = 30 * MINUTE;
const MAX_SESSION = 8 * 60 * MINUTE;
const CHUNK = 3 * 1024 * 1024; // Vercel caps request and response bodies at 4.5 MB
const MAX_FILE = 50 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

const cookie = (name, value, ms) =>
  `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${Math.floor(ms / 1000)}`;

function readCookie(req, name) {
  const pair = (req.headers.get('cookie') || '').split(/;\s*/).find((c) => c.startsWith(name + '='));
  return pair ? unsign(pair.slice(name.length + 1)) : null;
}

const text = (v, max, label) => {
  if (typeof v !== 'string' || v.length > max) fail(400, `${label} is missing or too long`);
  return v;
};

function sessionCookie(passkeyId, start = Date.now()) {
  const exp = Math.min(Date.now() + IDLE, start + MAX_SESSION);
  return cookie(SESSION, sign({ kind: 'session', passkeyId, start, exp }), exp - Date.now());
}

function challengeCookie(kind, challenge, extra = {}) {
  return cookie(CHALLENGE, sign({ kind, challenge, exp: Date.now() + 5 * MINUTE, ...extra }), 5 * MINUTE);
}

function takeChallenge(ctx, kind) {
  const c = readCookie(ctx.req, CHALLENGE);
  if (c?.kind !== kind) fail(400, 'That request expired. Try again.');
  ctx.cookies.push(cookie(CHALLENGE, '', 0));
  return c;
}

function spendChallenge(state, c) {
  state.usedChallenges = state.usedChallenges.filter((u) => u.exp > Date.now());
  if (state.usedChallenges.some((u) => u.challenge === c.challenge)) fail(400, 'That request was already used.');
  state.usedChallenges.push({ challenge: c.challenge, exp: c.exp });
}

async function session(ctx) {
  const s = readCookie(ctx.req, SESSION);
  if (s?.kind !== 'session') return null;
  const state = await readState();
  if (!state.passkeys.some((p) => p.id === s.passkeyId)) return null;
  return { ...s, state };
}

// A setup code works once. To recover from a lost passkey, set a new code in Vercel.
function codeIsUnused(state) {
  const code = process.env.VAULT_SETUP_CODE || '';
  return code.length >= 20 && !state.usedCodes.includes(sha256(code));
}

const publicPasskeys = (state, currentId) =>
  state.passkeys.map(({ id, name, createdAt }) => ({ id, name, createdAt, current: id === currentId }));

const findFile = (state, id) =>
  state.items.find((i) => i.id === id && i.kind === 'file') || fail(404, 'File not found');

const open = {
  async 'GET status'(ctx) {
    const s = await session(ctx);
    const state = s?.state || (await readState());
    return { unlocked: !!s, enrolled: state.passkeys.length > 0, canSetUp: codeIsUnused(state) };
  },

  async 'POST register-options'(ctx) {
    const { code } = await ctx.json();
    const s = await session(ctx);
    const state = s?.state || (await readState());
    let codeHash;
    if (!s) {
      if (!codeIsUnused(state) || typeof code !== 'string' || !safeEqual(code.trim(), process.env.VAULT_SETUP_CODE)) {
        fail(403, 'That setup code is not valid.');
      }
      codeHash = sha256(process.env.VAULT_SETUP_CODE);
    }
    const options = await generateRegistrationOptions({
      rpName: 'xranano vault',
      rpID: RP_ID,
      userName: 'xranano',
      userDisplayName: 'xranano',
      userID: new TextEncoder().encode('xranano-vault-owner'),
      attestationType: 'none',
      excludeCredentials: state.passkeys.map(({ id, transports }) => ({ id, transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    ctx.cookies.push(challengeCookie('register', options.challenge, { codeHash, by: s?.passkeyId }));
    return options;
  },

  async 'POST register-verify'(ctx) {
    const { response, name } = await ctx.json();
    const c = takeChallenge(ctx, 'register');
    const { verified, registrationInfo } = await verifyRegistrationResponse({
      response,
      expectedChallenge: c.challenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      requireUserVerification: true,
    }).catch(() => ({ verified: false }));
    if (!verified) fail(400, 'The passkey could not be verified.');
    const { id, publicKey, counter, transports } = registrationInfo.credential;
    await updateState((state) => {
      spendChallenge(state, c);
      if (c.codeHash) {
        if (state.usedCodes.includes(c.codeHash)) fail(403, 'That setup code was already used.');
        state.usedCodes.push(c.codeHash);
      } else if (!state.passkeys.some((p) => p.id === c.by)) {
        fail(401, 'Locked');
      }
      state.passkeys.push({
        id, counter, transports,
        publicKey: Buffer.from(publicKey).toString('base64url'),
        name: text(name, 60, 'Name').trim() || 'Passkey',
        createdAt: Date.now(),
      });
    });
    if (c.codeHash) ctx.cookies.push(sessionCookie(id));
    return { ok: true };
  },

  async 'POST login-options'(ctx) {
    const options = await generateAuthenticationOptions({ rpID: RP_ID, userVerification: 'required' });
    ctx.cookies.push(challengeCookie('login', options.challenge));
    return options;
  },

  async 'POST login-verify'(ctx) {
    const { response } = await ctx.json();
    const c = takeChallenge(ctx, 'login');
    const p = (await readState()).passkeys.find((k) => k.id === response?.id);
    if (!p) fail(401, 'This passkey does not open the vault.');
    const { verified, authenticationInfo } = await verifyAuthenticationResponse({
      response,
      expectedChallenge: c.challenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      requireUserVerification: true,
      credential: { id: p.id, publicKey: new Uint8Array(Buffer.from(p.publicKey, 'base64url')), counter: p.counter, transports: p.transports },
    }).catch(() => ({ verified: false }));
    if (!verified) fail(401, 'This passkey does not open the vault.');
    await updateState((state) => {
      spendChallenge(state, c);
      const k = state.passkeys.find((x) => x.id === p.id) || fail(401, 'This passkey does not open the vault.');
      k.counter = authenticationInfo.newCounter;
    });
    ctx.cookies.push(sessionCookie(p.id));
    return { ok: true };
  },

  async 'POST lock'(ctx) {
    ctx.cookies.push(cookie(SESSION, '', 0));
    return { ok: true };
  },
};

// Everything here runs only after the session has been checked.
const locked = {
  async 'GET items'(ctx, s) {
    return { items: s.state.items, passkeys: publicPasskeys(s.state, s.passkeyId) };
  },

  async 'POST save-note'(ctx) {
    const input = await ctx.json();
    const title = text(input.title, 200, 'Title').trim() || 'Untitled';
    const body = text(input.body, 200_000, 'Note');
    return updateState((state) => {
      let item = input.id && (state.items.find((i) => i.id === input.id && i.kind === 'note') || fail(404, 'Note not found'));
      if (!item) state.items.push((item = { id: randomUUID(), kind: 'note' }));
      return Object.assign(item, { title, body, updatedAt: Date.now() });
    });
  },

  async 'POST start-file'(ctx) {
    const { name, size, folder } = await ctx.json();
    const title = text(name, 255, 'File name');
    if (!Number.isInteger(size) || size < 1 || size > MAX_FILE) fail(400, 'Files must be between 1 byte and 50 MB.');
    const item = { id: randomUUID(), kind: 'file', folder: folder === 'id' ? 'id' : undefined, title, size, chunks: Math.ceil(size / CHUNK), ready: false, updatedAt: Date.now() };
    await updateState((state) => { state.items.push(item); });
    return { ...item, chunkSize: CHUNK };
  },

  async 'POST chunk'(ctx, s) {
    const file = findFile(s.state, ctx.query.get('id'));
    const n = Number(ctx.query.get('n'));
    if (file.ready || !Number.isInteger(n) || n < 0 || n >= file.chunks) fail(400, 'Unexpected file part');
    const data = Buffer.from(await ctx.req.arrayBuffer());
    const expected = n === file.chunks - 1 ? file.size - n * CHUNK : CHUNK;
    if (data.length !== expected) fail(400, 'File part has the wrong size');
    await writeChunk(file.id, n, data);
    return { ok: true };
  },

  async 'POST finish-file'(ctx, s) {
    const { id } = await ctx.json();
    const file = findFile(s.state, id);
    for (let n = 0; n < file.chunks; n++) if (!(await readChunk(id, n))) fail(400, 'The upload is incomplete.');
    return updateState((state) => Object.assign(findFile(state, id), { ready: true }));
  },

  async 'GET chunk'(ctx, s) {
    const file = findFile(s.state, ctx.query.get('id'));
    const n = Number(ctx.query.get('n'));
    if (!Number.isInteger(n) || n < 0 || n >= file.chunks) fail(400, 'Unexpected file part');
    const data = (await readChunk(file.id, n)) || fail(404, 'File part not found');
    return new Response(data, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment' } });
  },

  async 'POST delete'(ctx) {
    const { id } = await ctx.json();
    const item = (await readState()).items.find((i) => i.id === id) || fail(404, 'Item not found');
    if (item.kind === 'file') await removeChunks(id, item.chunks);
    await updateState((state) => { state.items = state.items.filter((i) => i.id !== id); });
    return { ok: true };
  },

  async 'POST delete-passkey'(ctx) {
    const { id } = await ctx.json();
    await updateState((state) => {
      if (state.passkeys.length < 2) fail(400, 'Add another passkey before removing this one.');
      state.passkeys = state.passkeys.filter((p) => p.id !== id);
    });
    return { ok: true };
  },
};

async function handle(req) {
  const url = new URL(req.url);
  const ctx = {
    req,
    query: url.searchParams,
    cookies: [],
    json: async () => {
      const body = await req.json().catch(() => null);
      return body && typeof body === 'object' ? body : fail(400, 'Bad request');
    },
  };
  let res;
  try {
    if (req.method === 'POST' && req.headers.get('origin') !== ORIGIN) fail(403, `Open the vault at ${ORIGIN}/vault`);
    const route = `${req.method} ${url.searchParams.get('action')}`;
    let result;
    if (Object.hasOwn(open, route)) {
      result = await open[route](ctx);
    } else if (Object.hasOwn(locked, route)) {
      const s = (await session(ctx)) || fail(401, 'Locked');
      result = await locked[route](ctx, s);
      ctx.cookies.push(sessionCookie(s.passkeyId, s.start));
    } else {
      fail(404, 'Not found');
    }
    res = result instanceof Response ? result : Response.json(result);
  } catch (e) {
    if (!(e instanceof HttpError)) console.error('vault:', e);
    res = Response.json(
      { error: e instanceof HttpError ? e.message : `The vault is not available (${e.name}). Check the function logs in Vercel.` },
      { status: e.status && e instanceof HttpError ? e.status : 500 },
    );
  }
  for (const c of ctx.cookies) res.headers.append('Set-Cookie', c);
  res.headers.set('Cache-Control', 'no-store');
  res.headers.set('X-Content-Type-Options', 'nosniff');
  return res;
}

export const GET = handle;
export const POST = handle;
