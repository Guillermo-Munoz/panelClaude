'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createClaudeTracker } = require('../lib/claude');

const NOW = Date.parse('2026-11-26T18:00:00.000Z');
const HOUR = 3600e3;

function assistant({ id, ts, model = 'claude-opus-5-5', out = 10, inp = 1, cw = 0, cr = 0, session = 's1', cwd = 'C:\\work\\alpha' }) {
  return JSON.stringify({
    type: 'assistant',
    timestamp: new Date(ts).toISOString(),
    sessionId: session,
    cwd,
    requestId: `req_${id}`,
    message: {
      id,
      model,
      usage: { input_tokens: inp, output_tokens: out, cache_creation_input_tokens: cw, cache_read_input_tokens: cr },
    },
  });
}

function setup(lines) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-claude-'));
  const dir = path.join(root, 'proj', 'sub');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return { root, file };
}

test('counts each message once even when the log repeats it', () => {
  const line = assistant({ id: 'm1', ts: NOW - HOUR, out: 100 });
  const { root } = setup([line, line, line]);
  const t = createClaudeTracker({ root, now: () => NOW });
  t.refresh();
  const s = t.summary();
  assert.equal(s.today.messages, 1);
  assert.equal(s.today.output, 100);
});

test('splits usage into today, last 5h and last 7 days windows', () => {
  const { root } = setup([
    assistant({ id: 'a', ts: NOW - 1 * HOUR, out: 1 }),
    assistant({ id: 'b', ts: NOW - 6 * HOUR, out: 2 }),
    assistant({ id: 'c', ts: NOW - 3 * 24 * HOUR, out: 4 }),
    assistant({ id: 'd', ts: NOW - 10 * 24 * HOUR, out: 8 }),
  ]);
  const t = createClaudeTracker({ root, now: () => NOW });
  t.refresh();
  const s = t.summary();
  assert.equal(s.last5h.output, 1);
  assert.equal(s.last7d.output, 7);
  assert.equal(s.daily.length, 7);
  assert.equal(s.daily.reduce((a, d) => a + d.output, 0), 7);
});

test('total sums input, output and both cache counters', () => {
  const { root } = setup([assistant({ id: 'x', ts: NOW - HOUR, inp: 1, out: 2, cw: 3, cr: 4 })]);
  const t = createClaudeTracker({ root, now: () => NOW });
  t.refresh();
  assert.equal(t.summary().last5h.total, 10);
});

test('groups by model and by session, ignoring synthetic and non-assistant lines', () => {
  const { root } = setup([
    assistant({ id: '1', ts: NOW - HOUR, model: 'claude-opus-5-5', out: 5, session: 's1' }),
    assistant({ id: '2', ts: NOW - 2 * HOUR, model: 'claude-haiku-5-5', out: 3, session: 's2', cwd: 'C:\\work\\beta' }),
    assistant({ id: '3', ts: NOW - HOUR, model: '<synthetic>', out: 99 }),
    JSON.stringify({ type: 'user', message: { usage: { output_tokens: 50 } } }),
    'not json {',
  ]);
  const t = createClaudeTracker({ root, now: () => NOW });
  t.refresh();
  const s = t.summary();
  assert.deepEqual(s.byModel.map((m) => m.model), ['claude-opus-5-5', 'claude-haiku-5-5']);
  assert.deepEqual(s.sessions.map((x) => x.project), ['alpha', 'beta']);
  assert.equal(s.last7d.output, 8);
});

test('reads only new lines on refresh, including a line split across writes', () => {
  const { root, file } = setup([assistant({ id: 'p', ts: NOW - HOUR, out: 1 })]);
  const t = createClaudeTracker({ root, now: () => NOW });
  t.refresh();
  const next = assistant({ id: 'q', ts: NOW - HOUR, out: 2 });
  fs.appendFileSync(file, next.slice(0, 20));
  t.refresh();
  assert.equal(t.summary().today.output, 1);
  fs.appendFileSync(file, next.slice(20) + '\n');
  t.refresh();
  assert.equal(t.summary().today.output, 3);
});

test('reports active when the last message is under two minutes old', () => {
  const { root } = setup([assistant({ id: 'z', ts: NOW - 30e3 })]);
  const t = createClaudeTracker({ root, now: () => NOW });
  t.refresh();
  const s = t.summary();
  assert.equal(s.active, true);
  assert.equal(s.lastActivity, NOW - 30e3);
});

test('current 5h window starts at the hour of its first message and projects the burn rate', () => {
  // NOW = 18:00Z. Old activity 9h ago forms a closed window; the current one starts at 16:00Z.
  const { root } = setup([
    assistant({ id: 'old', ts: NOW - 9 * HOUR, out: 50 }),
    assistant({ id: 'w1', ts: NOW - 100 * 60e3, inp: 0, out: 600 }), // 16:20Z
    assistant({ id: 'w2', ts: NOW - 40 * 60e3, inp: 0, out: 400 }), // 17:20Z
  ]);
  const t = createClaudeTracker({ root, now: () => NOW });
  t.refresh();
  const b = t.summary().block;
  assert.equal(b.start, Date.parse('2026-11-26T16:00:00.000Z'));
  assert.equal(b.end, Date.parse('2026-11-26T21:00:00.000Z'));
  assert.equal(b.total, 1000);
  assert.equal(b.minutesLeft, 180);
  assert.equal(b.tokensPerMin, 10); // 1000 tokens over 100 min since first message
  assert.equal(b.projectedTotal, 2800); // 1000 + 10/min * 180 min
});

test('no current window when the last message is older than the window', () => {
  const { root } = setup([assistant({ id: 'o', ts: NOW - 6 * HOUR })]);
  const t = createClaudeTracker({ root, now: () => NOW });
  t.refresh();
  assert.equal(t.summary().block, null);
});

test('sessions report start time, duration and git branch', () => {
  const lines = [
    assistant({ id: 's-a', ts: NOW - 50 * 60e3 }),
    assistant({ id: 's-b', ts: NOW - 10 * 60e3 }),
  ].map((l) => {
    const o = JSON.parse(l);
    o.gitBranch = 'feat/panel';
    return JSON.stringify(o);
  });
  const { root } = setup(lines);
  const t = createClaudeTracker({ root, now: () => NOW });
  t.refresh();
  const [s] = t.summary().sessions;
  assert.equal(s.firstTs, NOW - 50 * 60e3);
  assert.equal(s.lastTs, NOW - 10 * 60e3);
  assert.equal(s.branch, 'feat/panel');
});
