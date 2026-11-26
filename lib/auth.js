'use strict';
// Password hashing, persistent login sessions and a per-IP login limiter.
const crypto = require('node:crypto');
const fs = require('node:fs');

const DAY = 24 * 3600e3;
const KEY_LEN = 32;

// Stored format: scrypt$<salt base64>$<hash base64>
function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, KEY_LEN);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const [kind, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  if (expected.length !== KEY_LEN) return false;
  const actual = crypto.scryptSync(String(password), Buffer.from(salt, 'base64'), KEY_LEN);
  return crypto.timingSafeEqual(actual, expected);
}

// Same check as verifyPassword, without blocking the event loop while scrypt runs.
async function verifyPasswordAsync(password, stored) {
  if (typeof stored !== 'string') return false;
  const [kind, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  if (expected.length !== KEY_LEN) return false;
  const actual = await new Promise((resolve, reject) =>
    crypto.scrypt(String(password), Buffer.from(salt, 'base64'), KEY_LEN, (err, key) => (err ? reject(err) : resolve(key))),
  );
  return crypto.timingSafeEqual(actual, expected);
}

const digest = (token) => crypto.createHash('sha256').update(token).digest('hex');

// Sessions are stored as sha256(token) -> expiry, so a leaked file does not grant access.
// The file records a fingerprint of the password hash: after a password change every
// stored session is discarded on load, even if an old server process rewrote the file.
function createSessionStore({ file, fingerprint = '', ttlMs = 90 * DAY, now = () => Date.now() }) {
  const stamp = digest(String(fingerprint));
  let sessions = Object.create(null);
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && data.stamp === stamp && data.sessions && typeof data.sessions === 'object') {
      for (const [k, v] of Object.entries(data.sessions)) if (/^[0-9a-f]{64}$/.test(k) && Number.isFinite(v)) sessions[k] = v;
    }
  } catch {
    // no sessions yet
  }

  function save() {
    const t = now();
    for (const k of Object.keys(sessions)) if (sessions[k] <= t) delete sessions[k];
    try {
      fs.writeFileSync(file, JSON.stringify({ stamp, sessions }) + '\n', { mode: 0o600 });
    } catch (err) {
      // A locked or unwritable file (antivirus, full disk) must not take the server down:
      // sessions keep working in memory and the next save retries.
      console.error(`Could not save sessions: ${err.code || err.message}`);
    }
  }

  return {
    create() {
      const token = crypto.randomBytes(32).toString('base64url');
      sessions[digest(token)] = now() + ttlMs;
      save();
      return token;
    },
    isValid(token) {
      if (typeof token !== 'string' || token.length === 0 || token.length > 200) return false;
      const key = digest(token);
      const expires = sessions[key];
      const t = now();
      if (!expires || expires <= t) return false;
      if (expires - t < ttlMs / 2) {
        sessions[key] = t + ttlMs;
        save();
      }
      return true;
    },
    revoke(token) {
      if (typeof token !== 'string' || token.length === 0 || token.length > 200) return;
      const key = digest(token);
      if (!(key in sessions)) return;
      delete sessions[key];
      save();
    },
    clear() {
      sessions = Object.create(null);
      save();
    },
  };
}

function createLoginLimiter({ maxFailures = 5, lockMs = 5 * 60e3, windowMs = 15 * 60e3, now = () => Date.now() } = {}) {
  const byIp = new Map(); // ip -> { failures, first, lockedUntil }

  const limiter = {
    // Checks and counts an attempt in one synchronous step, before any await, so
    // parallel requests cannot all pass the check. success() refunds it.
    reserve(ip) {
      const gate = limiter.check(ip);
      if (gate.allowed) limiter.fail(ip);
      return gate;
    },
    check(ip) {
      const e = byIp.get(ip);
      const t = now();
      if (!e) return { allowed: true, retryAfterMs: 0 };
      if (e.lockedUntil > t) return { allowed: false, retryAfterMs: e.lockedUntil - t };
      if (e.lockedUntil || t - e.first > windowMs) byIp.delete(ip);
      return { allowed: true, retryAfterMs: 0 };
    },
    fail(ip) {
      const t = now();
      let e = byIp.get(ip);
      if (!e || t - e.first > windowMs) {
        e = { failures: 0, first: t, lockedUntil: 0 };
        byIp.set(ip, e);
      }
      e.failures += 1;
      if (e.failures >= maxFailures) e.lockedUntil = t + lockMs;
    },
    success(ip) {
      byIp.delete(ip);
    },
  };
  return limiter;
}

module.exports = { hashPassword, verifyPassword, verifyPasswordAsync, createSessionStore, createLoginLimiter };
