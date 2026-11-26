'use strict';
// Samples PC metrics in the background. Read-only: lists processes, never stops them.
const os = require('node:os');
const fs = require('node:fs');
const { execFile } = require('node:child_process');

const HISTORY_SIZE = 150; // 5 minutes at one sample every 2 s
const IS_WINDOWS = process.platform === 'win32';

function cpuTimes() {
  return os.cpus().map(({ times: t }) => ({ idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq }));
}

function percent(prev, cur) {
  const dt = cur.total - prev.total;
  return dt > 0 ? Math.round((1 - (cur.idle - prev.idle) / dt) * 100) : 0;
}

function createRing(size) {
  const items = [];
  return {
    push(v) {
      items.push(v);
      if (items.length > size) items.shift();
    },
    values: () => items.slice(),
  };
}

function detectDrives() {
  if (!IS_WINDOWS) return ['/'];
  const drives = [];
  for (let c = 67; c <= 90; c++) {
    const d = `${String.fromCharCode(c)}:\\`;
    try {
      fs.statfsSync(d);
      drives.push(d);
    } catch {
      // not mounted
    }
  }
  return drives;
}

function readDisks(drives) {
  const out = [];
  for (const d of drives) {
    try {
      const s = fs.statfsSync(d);
      const total = s.blocks * s.bsize;
      if (total > 0) out.push({ name: d.replace(/\\$/, ''), total, used: total - s.bavail * s.bsize });
    } catch {
      // drive went away
    }
  }
  return out;
}

// Parses `tasklist /fo csv /nh` output: "name","pid","session","#","12.345 K"
function parseTasklist(text) {
  const procs = [];
  for (const line of text.split(/\r?\n/)) {
    const cols = line.match(/"([^"]*)"/g);
    if (!cols || cols.length < 5) continue;
    const name = cols[0].slice(1, -1);
    const kb = Number(cols[4].replace(/\D/g, ''));
    procs.push({ name, memory: kb * 1024 });
  }
  return procs;
}

// Parses `netstat -e`: the "Bytes" row holds received and sent totals (label is not localized).
function parseNetstat(text) {
  const m = /^\s*Bytes\s+(\d+)\s+(\d+)/m.exec(text);
  return m ? { rx: Number(m[1]), tx: Number(m[2]) } : null;
}

function csvCells(line) {
  return (line.match(/"([^"]*)"/g) || []).map((c) => c.slice(1, -1));
}

// Parses one `typeperf` sample of GPU Engine utilization and GPU Adapter Memory.
// Usage follows Task Manager: per adapter, sum each engine type across processes,
// then take the busiest engine type.
function parseTypeperfGpu(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.startsWith('"'));
  if (lines.length < 2) return null;
  const header = csvCells(lines[0]);
  const row = csvCells(lines[1]);
  const engines = new Map();
  let memoryUsed = 0;
  let found = false;
  for (let i = 1; i < header.length; i++) {
    const v = Number(row[i]);
    if (!Number.isFinite(v)) continue;
    const name = header[i];
    if (name.includes('\\GPU Engine(')) {
      const luid = (/luid_([0-9a-fx_]+?)_phys/i.exec(name) || [])[1] || '';
      const type = (/engtype_([^)]+)\)/.exec(name) || [])[1] || '';
      const key = `${luid}|${type}`;
      engines.set(key, (engines.get(key) || 0) + v);
      found = true;
    } else if (name.includes('\\GPU Adapter Memory(') && name.endsWith('\\Dedicated Usage')) {
      memoryUsed += v;
      found = true;
    }
  }
  if (!found) return null;
  const busiest = Math.max(0, ...engines.values());
  return { usage: Math.min(100, Math.round(busiest)), memoryUsed };
}

// Runs a command at a fixed interval without overlapping slow runs.
function every(ms, cmd, args, onOutput) {
  let busy = false;
  const run = () => {
    if (busy) return;
    busy = true;
    execFile(cmd, args, { windowsHide: true, timeout: ms * 3, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      busy = false;
      if (!err) onOutput(stdout);
    });
  };
  run();
  setInterval(run, ms).unref();
}

function createSystemSampler({ sampleMs = 2000, procMs = 10000, gpuMs = 4000 } = {}) {
  let prev = cpuTimes();
  let cpu = { usage: 0, perCore: prev.map(() => 0) };
  let net = null; // { rxPerSec, txPerSec }
  let gpu = null; // { usage, memoryUsed }
  let processes = { count: null, claude: { count: null, memory: null } };
  let lastNet = null;
  const drives = detectDrives();
  const history = createRing(HISTORY_SIZE);

  setInterval(() => {
    const cur = cpuTimes();
    const perCore = cur.map((c, i) => (prev[i] ? percent(prev[i], c) : 0));
    const sum = (arr, k) => arr.reduce((a, x) => a + x[k], 0);
    const usage = percent({ idle: sum(prev, 'idle'), total: sum(prev, 'total') }, { idle: sum(cur, 'idle'), total: sum(cur, 'total') });
    cpu = { usage, perCore };
    prev = cur;
    const total = os.totalmem();
    history.push({
      t: Date.now(),
      cpu: usage,
      mem: Math.round(((total - os.freemem()) / total) * 100),
      rx: net ? net.rxPerSec : null,
      tx: net ? net.txPerSec : null,
      gpu: gpu ? gpu.usage : null,
    });
  }, sampleMs).unref();

  if (IS_WINDOWS) {
    every(procMs, 'tasklist', ['/fo', 'csv', '/nh'], (stdout) => {
      const procs = parseTasklist(stdout);
      const claude = procs.filter((p) => /claude/i.test(p.name));
      processes = {
        count: procs.length,
        claude: { count: claude.length, memory: claude.reduce((a, p) => a + p.memory, 0) },
      };
    });

    every(sampleMs, 'netstat', ['-e'], (stdout) => {
      const cur = parseNetstat(stdout);
      if (!cur) return;
      const t = Date.now();
      if (lastNet && t > lastNet.t) {
        const secs = (t - lastNet.t) / 1000;
        // Counters wrap at 2^32 on some adapters: skip that sample instead of reporting a negative rate.
        const rx = cur.rx - lastNet.rx;
        const tx = cur.tx - lastNet.tx;
        if (rx >= 0 && tx >= 0) net = { rxPerSec: Math.round(rx / secs), txPerSec: Math.round(tx / secs) };
      }
      lastNet = { ...cur, t };
    });

    every(gpuMs, 'typeperf', ['\\GPU Engine(*)\\Utilization Percentage', '\\GPU Adapter Memory(*)\\Dedicated Usage', '-sc', '1'], (stdout) => {
      gpu = parseTypeperfGpu(stdout);
    });
  }

  function snapshot() {
    const cpus = os.cpus();
    const total = os.totalmem();
    return {
      hostname: os.hostname(),
      uptime: os.uptime(),
      cpu: { model: (cpus[0] && cpus[0].model.trim()) || '', cores: cpus.length, ...cpu },
      memory: { total, used: total - os.freemem() },
      gpu,
      network: net,
      disks: readDisks(drives),
      processes,
      history: history.values(),
    };
  }

  return { snapshot };
}

module.exports = { createSystemSampler, parseTasklist, parseNetstat, parseTypeperfGpu, createRing };
