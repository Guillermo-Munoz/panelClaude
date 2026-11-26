'use strict';
// Reads Claude Code session logs (~/.claude/projects/**/*.jsonl) incrementally
// and aggregates token usage. Read-only: never writes to the logs.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const HOUR = 3600e3;
const DAY = 24 * HOUR;
const RETENTION_MS = 30 * DAY;
const ACTIVE_MS = 2 * 60e3;
const BLOCK_MS = 5 * HOUR;
const NEWLINE = 0x0a;

function zero() {
  return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0, messages: 0 };
}

function add(acc, e) {
  acc.input += e.input;
  acc.output += e.output;
  acc.cacheWrite += e.cacheWrite;
  acc.cacheRead += e.cacheRead;
  acc.total += e.input + e.output + e.cacheWrite + e.cacheRead;
  acc.messages += 1;
  return acc;
}

function projectName(cwd) {
  if (typeof cwd !== 'string') return '';
  return cwd.split(/[\\/]/).filter(Boolean).pop() || '';
}

// Approximates Claude's 5-hour usage window: a window opens at the hour of the
// first message after the previous window ended, and lasts five hours.
function currentBlock(entries, t) {
  let start = null;
  let first = 0;
  let acc = null;
  for (const e of [...entries].sort((a, b) => a.ts - b.ts)) {
    if (start === null || e.ts >= start + BLOCK_MS) {
      start = Math.floor(e.ts / HOUR) * HOUR;
      first = e.ts;
      acc = zero();
    }
    add(acc, e);
  }
  if (start === null || t >= start + BLOCK_MS) return null;
  const elapsedMin = Math.max(1, (t - first) / 60e3);
  const minutesLeft = Math.ceil((start + BLOCK_MS - t) / 60e3);
  const perMin = acc.total / elapsedMin;
  return {
    start,
    end: start + BLOCK_MS,
    ...acc,
    minutesLeft,
    tokensPerMin: Math.round(perMin),
    outputPerMin: Math.round(acc.output / elapsedMin),
    projectedTotal: Math.round(acc.total + perMin * minutesLeft),
  };
}

function listJsonl(dir, out = []) {
  let items;
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const it of items) {
    const p = path.join(dir, it.name);
    if (it.isDirectory()) listJsonl(p, out);
    else if (it.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

function createClaudeTracker({ root = path.join(os.homedir(), '.claude', 'projects'), now = () => Date.now() } = {}) {
  const files = new Map(); // file -> { offset, rest: Buffer }
  const seen = new Set();
  let entries = [];

  function ingestLine(line) {
    if (!line.includes('"usage"')) return;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      return;
    }
    const msg = o && o.type === 'assistant' ? o.message : null;
    if (!msg || !msg.usage || !msg.model || msg.model === '<synthetic>') return;
    // The log repeats one API message once per content block; count it once.
    const key = msg.id || o.uuid;
    if (key) {
      if (seen.has(key)) return;
      seen.add(key);
    }
    const ts = Date.parse(o.timestamp);
    if (!Number.isFinite(ts) || ts < now() - RETENTION_MS) return;
    const u = msg.usage;
    entries.push({
      ts,
      model: msg.model,
      input: u.input_tokens || 0,
      output: u.output_tokens || 0,
      cacheWrite: u.cache_creation_input_tokens || 0,
      cacheRead: u.cache_read_input_tokens || 0,
      sessionId: o.sessionId || '',
      project: projectName(o.cwd),
      branch: typeof o.gitBranch === 'string' && o.gitBranch !== 'HEAD' ? o.gitBranch : '',
    });
  }

  function readNew(file) {
    let size;
    try {
      size = fs.statSync(file).size;
    } catch {
      files.delete(file);
      return;
    }
    let state = files.get(file);
    if (!state || size < state.offset) {
      state = { offset: 0, rest: Buffer.alloc(0) };
      files.set(file, state);
    }
    if (size === state.offset) return;
    const len = size - state.offset;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, 'r');
    let read;
    try {
      read = fs.readSync(fd, buf, 0, len, state.offset);
    } finally {
      fs.closeSync(fd);
    }
    state.offset += read;
    const data = state.rest.length ? Buffer.concat([state.rest, buf.subarray(0, read)]) : buf.subarray(0, read);
    // Split on the last newline byte so a multi-byte character or a
    // half-written line is kept for the next refresh.
    const nl = data.lastIndexOf(NEWLINE);
    if (nl === -1) {
      state.rest = Buffer.from(data);
      return;
    }
    state.rest = Buffer.from(data.subarray(nl + 1));
    for (const line of data.toString('utf8', 0, nl).split('\n')) ingestLine(line);
  }

  function refresh() {
    for (const file of listJsonl(root)) readNew(file);
    const cutoff = now() - RETENTION_MS;
    if (entries.length && entries.some((e) => e.ts < cutoff)) entries = entries.filter((e) => e.ts >= cutoff);
  }

  function summary() {
    const t = now();
    const dayStart = new Date(t);
    dayStart.setHours(0, 0, 0, 0);
    const today = dayStart.getTime();
    const weekStart = t - 7 * DAY;

    const s = { today: zero(), last5h: zero(), last7d: zero() };
    const models = new Map();
    const sessions = new Map();
    const daily = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      daily.push({ date: d.getTime(), ...zero() });
    }
    let lastActivity = 0;

    for (const e of entries) {
      if (e.ts > lastActivity) lastActivity = e.ts;
      if (e.ts >= today) add(s.today, e);
      if (e.ts >= t - 5 * HOUR) add(s.last5h, e);
      if (e.ts < weekStart) continue;
      add(s.last7d, e);
      if (!models.has(e.model)) models.set(e.model, { model: e.model, ...zero() });
      add(models.get(e.model), e);
      for (let i = daily.length - 1; i >= 0; i--) {
        if (e.ts >= daily[i].date) {
          add(daily[i], e);
          break;
        }
      }
      let sess = sessions.get(e.sessionId);
      if (!sess) {
        sess = { sessionId: e.sessionId, project: e.project, branch: e.branch, model: e.model, firstTs: e.ts, lastTs: 0, ...zero() };
        sessions.set(e.sessionId, sess);
      }
      add(sess, e);
      if (e.ts < sess.firstTs) sess.firstTs = e.ts;
      if (e.ts >= sess.lastTs) {
        sess.lastTs = e.ts;
        sess.model = e.model;
        if (e.project) sess.project = e.project;
        if (e.branch) sess.branch = e.branch;
      }
    }

    return {
      ...s,
      daily,
      byModel: [...models.values()].sort((a, b) => b.total - a.total),
      sessions: [...sessions.values()].sort((a, b) => b.lastTs - a.lastTs).slice(0, 8),
      block: currentBlock(entries, t),
      lastActivity: lastActivity || null,
      active: lastActivity > 0 && t - lastActivity < ACTIVE_MS,
    };
  }

  return { refresh, summary };
}

module.exports = { createClaudeTracker };
