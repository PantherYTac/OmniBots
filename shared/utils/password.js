/**
 * Shared Password Hashing & Verification Utility
 * Guarantees /setup, /login, Settings updates, and ENV bootstrap
 * always use the exact same bcrypt algorithm, salt rounds, and byte validation.
 */

const bcrypt = require('bcryptjs');

const BCRYPT_ROUNDS = 12;
const MAX_PASSWORD_BYTES = 72;

function isBcryptHash(value) {
  return typeof value === 'string' && /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(value);
}

function validatePasswordInput(plain) {
  if (typeof plain !== 'string' || plain.length === 0) {
    return { ok: false, reason: 'EMPTY_PASSWORD' };
  }
  const byteLength = Buffer.byteLength(plain, 'utf8');
  if (byteLength > MAX_PASSWORD_BYTES) {
    return { ok: false, reason: 'PASSWORD_TOO_LONG', byteLength };
  }
  return { ok: true, byteLength };
}

async function hashPassword(plain) {
  const check = validatePasswordInput(plain);
  if (!check.ok) {
    throw new Error(
      check.reason === 'PASSWORD_TOO_LONG'
        ? `Password exceeds maximum allowable limit of ${MAX_PASSWORD_BYTES} bytes.`
        : 'Password must be a non-empty string.'
    );
  }
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

function hashPasswordSync(plain) {
  const check = validatePasswordInput(plain);
  if (!check.ok) {
    throw new Error(
      check.reason === 'PASSWORD_TOO_LONG'
        ? `Password exceeds maximum allowable limit of ${MAX_PASSWORD_BYTES} bytes.`
        : 'Password must be a non-empty string.'
    );
  }
  return bcrypt.hashSync(plain, BCRYPT_ROUNDS);
}

async function verifyPassword(plain, storedHash) {
  const check = validatePasswordInput(plain);
  if (!check.ok) return false;
  if (!isBcryptHash(storedHash)) return false;
  return await bcrypt.compare(plain, storedHash);
}

module.exports = {
  BCRYPT_ROUNDS,
  MAX_PASSWORD_BYTES,
  isBcryptHash,
  validatePasswordInput,
  hashPassword,
  hashPasswordSync,
  verifyPassword
};
