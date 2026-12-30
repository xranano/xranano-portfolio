import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

function key(purpose) {
  const secret = process.env.VAULT_SECRET || '';
  if (secret.length < 32) throw new Error('VAULT_SECRET is missing or shorter than 32 characters');
  return Buffer.from(hkdfSync('sha256', secret, 'xranano-vault', purpose, 32));
}

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

// Hashing first gives equal lengths, so the comparison leaks nothing.
export const safeEqual = (a, b) => timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));

// The path is authenticated too, so stored blobs cannot be swapped for one another.
export function encrypt(data, path) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key('storage'), iv);
  c.setAAD(Buffer.from(path));
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

export function decrypt(data, path) {
  const d = createDecipheriv('aes-256-gcm', key('storage'), data.subarray(0, 12), { authTagLength: 16 });
  d.setAAD(Buffer.from(path));
  d.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([d.update(data.subarray(28)), d.final()]);
}

const mac = (text) => createHmac('sha256', key('cookies')).update(text).digest('base64url');

export function sign(payload) {
  const text = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${text}.${mac(text)}`;
}

export function unsign(token) {
  const [text, sig] = (token || '').split('.');
  if (!text || !sig || !safeEqual(sig, mac(text))) return null;
  const payload = JSON.parse(Buffer.from(text, 'base64url').toString());
  return payload.exp > Date.now() ? payload : null;
}
