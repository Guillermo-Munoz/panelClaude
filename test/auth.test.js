'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hashPassword, verifyPassword, verifyPasswordAsync, createSessionStore, createLoginLimiter } = require('../lib/auth');

const DAY = 24 * 3600e3;

function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'panel-auth-')), 'sessions.json');
}

test('a hashed password verifies only with the same password', () => {
  const stored = hashPassword('correct horse');
  assert.match(stored, /^scrypt\$/);
  assert.ok(!stored.includes('correct horse'));
  assert.equal(verifyPassword('correct horse', stored), true);
  assert.equal(verifyPassword('wrong', stored), false);
});

test('verifyPassword rejects missing or malformed hashes', () => {
  assert.equal(verifyPassword('x', undefined), false);
  assert.equal(verifyPassword('x', 'plain-text'), false);
  assert.equal(verifyPassword('x', 'scrypt$$'), false);
});

test('two hashes of the same password differ (random salt)', () => {
  assert.notEqual(hashPassword('same'), hashPassword('same'));
});

test('sessions are valid until they expire and survive a restart', () => {
  const file = tmpFile();
  let now = 1_000_000;
  const store = createSessionStore({ file, ttlMs: 10 * DAY, now: () => now });
  const token = store.create();
  assert.equal(store.isValid(token), true);
  assert.equal(store.isValid('forged'), false);
  assert.equal(store.isValid(''), false);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(token), 'raw token must not be stored');

  const reloaded = createSessionStore({ file, ttlMs: 10 * DAY, now: () => now });
  assert.equal(reloaded.isValid(token), true);

  now += 11 * DAY;
  assert.equal(reloaded.isValid(token), false);
});

test('a session used past half its life is extended', () => {
  const file = tmpFile();
  let now = 0;
  const store = createSessionStore({ file, ttlMs: 10 * DAY, now: () => now });
  const token = store.create();
  now = 6 * DAY;
  assert.equal(store.isValid(token), true); // extends to 16 days
  now = 15 * DAY;
  assert.equal(store.isValid(token), true);
});

test('revoke ends one session and clear ends all', () => {
  const file = tmpFile();
  const store = createSessionStore({ file, now: () => 0 });
  const a = store.create();
  const b = store.create();
  store.revoke(a);
  assert.equal(store.isValid(a), false);
  assert.equal(store.isValid(b), true);
  store.clear();
  assert.equal(store.isValid(b), false);
});

test('login limiter locks an IP after 5 failures and unlocks later', () => {
  let now = 0;
  const lim = createLoginLimiter({ now: () => now });
  for (let i = 0; i < 5; i++) {
    assert.equal(lim.check('1.1.1.1').allowed, true);
    lim.fail('1.1.1.1');
  }
  const blocked = lim.check('1.1.1.1');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterMs, 5 * 60e3);
  assert.equal(lim.check('2.2.2.2').allowed, true, 'other IPs are unaffected');
  now += 5 * 60e3;
  assert.equal(lim.check('1.1.1.1').allowed, true);
});

test('a successful login resets the failure count', () => {
  const lim = createLoginLimiter({ now: () => 0 });
  for (let i = 0; i < 4; i++) lim.fail('ip');
  lim.success('ip');
  for (let i = 0; i < 4; i++) lim.fail('ip');
  assert.equal(lim.check('ip').allowed, true);
});

test('sessions saved under another password are discarded on load', () => {
  const file = tmpFile();
  const old = createSessionStore({ file, fingerprint: 'hash-of-old-password', now: () => 0 });
  const token = old.create();
  const same = createSessionStore({ file, fingerprint: 'hash-of-old-password', now: () => 0 });
  assert.equal(same.isValid(token), true);
  const changed = createSessionStore({ file, fingerprint: 'hash-of-new-password', now: () => 0 });
  assert.equal(changed.isValid(token), false);
});

test('a failed write of the sessions file does not throw', () => {
  const file = path.join(os.tmpdir(), 'panel-missing-dir-' + Date.now(), 'nested', 'sessions.json');
  const store = createSessionStore({ file, now: () => 0 });
  const token = store.create();
  assert.equal(store.isValid(token), true, 'session still works in memory');
});

test('revoking an unknown token does not write the sessions file', () => {
  const file = tmpFile();
  const store = createSessionStore({ file, now: () => 0 });
  store.revoke('unknown');
  assert.equal(fs.existsSync(file), false);
});

test('verifyPasswordAsync matches verifyPassword', async () => {
  const stored = hashPassword('abc123');
  assert.equal(await verifyPasswordAsync('abc123', stored), true);
  assert.equal(await verifyPasswordAsync('nope', stored), false);
  assert.equal(await verifyPasswordAsync('x', 'garbage'), false);
});

test('reserving an attempt counts it before the password is checked', () => {
  const lim = createLoginLimiter({ now: () => 0 });
  const results = [];
  for (let i = 0; i < 8; i++) results.push(lim.reserve('ip').allowed);
  assert.deepEqual(results, [true, true, true, true, true, false, false, false]);
  lim.success('ip');
  assert.equal(lim.reserve('ip').allowed, true, 'a correct password clears the lock');
});
