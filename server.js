'use strict';
// panelClaude: read-only dashboard server for PC and Claude Code metrics.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createClaudeTracker } = require('./lib/claude');
const { createSystemSampler } = require('./lib/system');
const { verifyPasswordAsync, createSessionStore, createLoginLimiter } = require('./lib/auth');
const { loadConfig, setPasswordInteractive } = require('./lib/password');

const PORT = process.env.PORT !== undefined && process.env.PORT !== '' ? Number(process.env.PORT) : 8787;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.PANEL_DATA_DIR || __dirname;
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const CLAUDE_REFRESH_MS = 5000;
const MAX_BODY = 1024;

// Fixed allow-list: no path from the URL ever reaches the filesystem.
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
};

function send(res, status, type, body, extra = {}) {
  res.writeHead(status, { 'Content-Type': type, ...SECURITY_HEADERS, ...extra });
  res.end(body);
}

function sendJson(res, status, obj, extra = {}) {
  send(res, status, 'application/json', JSON.stringify(obj), { 'Cache-Control': 'no-store', ...extra });
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        resolve(null);
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
    req.on('close', () => resolve(null)); // aborted mid-body: settle instead of hanging
  });
}

// Only answer API calls addressed to an IP literal, localhost or this PC's name.
// A page on another site that rebinds its domain to this PC sends its own Host and is refused.
function hostAllowed(req) {
  const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  return (
    /^(\d{1,3}\.){3}\d{1,3}$/.test(host) ||
    host.startsWith('[') ||
    host === 'localhost' ||
    host === os.hostname().toLowerCase()
  );
}

async function ensurePassword() {
  const cfg = loadConfig(CONFIG_FILE);
  if (cfg.passwordHash) return cfg;
  if (!process.stdin.isTTY) {
    console.error('No password set. Run `npm run password` in a terminal first.');
    process.exit(1);
  }
  console.log('No password set yet. Choose the password you will type on your phone.');
  return setPasswordInteractive(CONFIG_FILE);
}

async function main() {
  const { passwordHash } = await ensurePassword();
  const sessions = createSessionStore({ file: SESSIONS_FILE, fingerprint: passwordHash });
  const limiter = createLoginLimiter();
  const claude = createClaudeTracker();
  const system = createSystemSampler();

  const t0 = Date.now();
  claude.refresh();
  let lastClaudeRefresh = Date.now();
  console.log(`Claude logs indexed in ${lastClaudeRefresh - t0} ms`);

  const sessionToken = (req) => String(req.headers['x-panel-token'] || '');

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://local');
    } catch {
      return send(res, 400, 'text/plain', 'Bad request');
    }
    const route = `${req.method} ${url.pathname}`;

    if (url.pathname.startsWith('/api/') && !hostAllowed(req)) {
      return send(res, 421, 'text/plain', 'Misdirected request');
    }

    if (route === 'POST /api/login') {
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
        return send(res, 415, 'text/plain', 'Expected application/json');
      }
      const ip = req.socket.remoteAddress || '';
      // Counted before the body is read, so parallel guesses cannot all pass.
      const gate = limiter.reserve(ip);
      if (!gate.allowed) {
        const secs = Math.ceil(gate.retryAfterMs / 1000);
        return sendJson(res, 429, { error: 'locked', retryAfter: secs }, { 'Retry-After': String(secs) });
      }
      const body = await readJsonBody(req);
      const password = body && typeof body.password === 'string' ? body.password : '';
      if (!password || password.length > 200 || !(await verifyPasswordAsync(password, passwordHash))) {
        console.log(`Failed login from ${ip}`);
        return sendJson(res, 401, { error: 'wrong_password' });
      }
      limiter.success(ip);
      console.log(`New session for ${ip}`);
      return sendJson(res, 200, { token: sessions.create() });
    }

    if (route === 'POST /api/logout') {
      sessions.revoke(sessionToken(req));
      return send(res, 204, 'text/plain', '');
    }

    if (route === 'GET /api/stats') {
      if (!sessions.isValid(sessionToken(req))) return sendJson(res, 401, { error: 'unauthorized' });
      if (Date.now() - lastClaudeRefresh > CLAUDE_REFRESH_MS) {
        try {
          claude.refresh();
        } catch (err) {
          console.error('Claude refresh failed:', err.message);
        }
        lastClaudeRefresh = Date.now();
      }
      return sendJson(res, 200, { now: Date.now(), system: system.snapshot(), claude: claude.summary() });
    }

    if (req.method !== 'GET') return send(res, 405, 'text/plain', 'Method not allowed');
    const entry = STATIC[url.pathname];
    if (!entry) return send(res, 404, 'text/plain', 'Not found');
    fs.readFile(path.join(PUBLIC_DIR, entry[0]), (err, data) => {
      if (err) return send(res, 500, 'text/plain', 'Read error');
      send(res, 200, entry[1], data, { 'Cache-Control': 'no-cache' });
    });
  }

  // Any unexpected error answers 500 instead of crashing the process.
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error('Request failed:', err.message);
      if (!res.headersSent) send(res, 500, 'text/plain', 'Internal error');
      else res.destroy();
    });
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use: panelClaude is probably already running.`);
      console.error(`Close the other instance, or start on another port: set PORT=8788 (PowerShell: $env:PORT=8788) and run npm start again.`);
    } else {
      console.error('Server error:', err.message);
    }
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    console.log(`panelClaude listening on port ${server.address().port}`);
    const ips = Object.values(os.networkInterfaces())
      .flat()
      .filter((i) => i && i.family === 'IPv4' && !i.internal)
      .map((i) => i.address);
    console.log('Open on your phone (same Wi-Fi) and sign in with your password:');
    for (const ip of ips) console.log(`  http://${ip}:${server.address().port}/`);
    console.log('Change the password with: npm run password');
  });
}

process.on('unhandledRejection', (err) => {
  console.error('Unhandled error:', err && err.message ? err.message : err);
});

main();
