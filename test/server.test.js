'use strict';
// Starts the real server on a random port with its own data directory.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hashPassword } = require('../lib/auth');

const PASSWORD = 'secret-pass';

function startServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-server-'));
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ passwordHash: hashPassword(PASSWORD) }));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1', PANEL_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    child.on('exit', (code) => reject(new Error('server exited ' + code)));
    child.stdout.on('data', (d) => {
      const m = /listening on port (\d+)/.exec(String(d));
      if (m) resolve({ child, dataDir, base: `http://127.0.0.1:${m[1]}`, port: Number(m[1]) });
    });
  });
}

const login = (base, password, type = 'application/json') =>
  fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': type }, body: JSON.stringify({ password }) });

test('server stays up after a malformed request target', async (t) => {
  const s = await startServer();
  t.after(() => s.child.kill());
  const reply = await new Promise((resolve) => {
    const sock = net.connect(s.port, '127.0.0.1', () => sock.write('GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'));
    let buf = '';
    sock.on('data', (d) => { buf += d; sock.end(); });
    sock.on('close', () => resolve(buf));
  });
  assert.match(reply, /^HTTP\/1\.1 400/);
  assert.equal((await fetch(s.base + '/api/stats')).status, 401, 'still serving');
});

test('parallel wrong logins cannot exceed five attempts', async (t) => {
  const s = await startServer();
  t.after(() => s.child.kill());
  const codes = await Promise.all(Array.from({ length: 12 }, () => login(s.base, 'wrong').then((r) => r.status)));
  assert.equal(codes.filter((c) => c === 401).length, 5);
  assert.equal(codes.filter((c) => c === 429).length, 7);
});

test('login requires a JSON body and a LAN host', async (t) => {
  const s = await startServer();
  t.after(() => s.child.kill());
  assert.equal((await login(s.base, PASSWORD, 'text/plain')).status, 415);
  const rebinding = await new Promise((resolve) => {
    const sock = net.connect(s.port, '127.0.0.1', () =>
      sock.write('POST /api/login HTTP/1.1\r\nHost: evil.example\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}'));
    let buf = '';
    sock.on('data', (d) => { buf += d; });
    sock.on('close', () => resolve(buf));
  });
  assert.match(rebinding, /^HTTP\/1\.1 421/);
  const ok = await login(s.base, PASSWORD);
  assert.equal(ok.status, 200);
  const { token } = await ok.json();
  assert.equal((await fetch(s.base + '/api/stats', { headers: { 'x-panel-token': token } })).status, 200);
});

test('logout with an unknown token does not touch the disk', async (t) => {
  const s = await startServer();
  t.after(() => s.child.kill());
  const r = await fetch(s.base + '/api/logout', { method: 'POST', headers: { 'x-panel-token': 'nobody' } });
  assert.equal(r.status, 204);
  assert.equal(fs.existsSync(path.join(s.dataDir, 'sessions.json')), false);
});
