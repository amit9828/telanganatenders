import crypto from 'crypto';

const PREFIX = 'scrypt$';
const KEY_LENGTH = 64;

export function isHashedPassword(stored) {
  return String(stored || '').startsWith(PREFIX);
}

export function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(plain), salt, KEY_LENGTH).toString('hex');
  return `${PREFIX}${salt}$${hash}`;
}

function sameBytes(a, b) {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Accepts scrypt hashes and legacy plain-text records (callers upgrade those on success). */
export function verifyPassword(stored, plain) {
  const saved = String(stored || '');
  const given = String(plain ?? '');
  if (!saved || !given) return false;
  if (!isHashedPassword(saved)) {
    return sameBytes(Buffer.from(saved), Buffer.from(given));
  }
  const [, salt, hash] = saved.split('$');
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  const actual = crypto.scryptSync(given, salt, expected.length || KEY_LENGTH);
  return sameBytes(expected, actual);
}
