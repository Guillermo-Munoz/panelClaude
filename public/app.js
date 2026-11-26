'use strict';

const POLL_MS = 3000;
const TOKEN_KEY = 'panelClaude.token';

const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function fmtTokens(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + 'k';
  return String(n);
}

function fmtBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return n.toFixed(i >= 3 ? 1 : 0) + ' ' + units[i];
}

function fmtAgo(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return 'hace ' + s + ' s';
  const m = Math.round(s / 60);
  if (m < 60) return 'hace ' + m + ' min';
  const h = Math.round(m / 60);
  if (h < 48) return 'hace ' + h + ' h';
  return 'hace ' + Math.round(h / 24) + ' días';
}

function fmtUptime(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d ? `${d}d ${h}h` : `${h}h ${m}m`;
}

function fmtRate(bytesPerSec) {
  return fmtBytes(bytesPerSec) + '/s';
}

function fmtDuration(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 1) return '<1 min';
  if (m < 60) return m + ' min';
  return Math.floor(m / 60) + ' h ' + (m % 60) + ' min';
}

function fmtClock(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// Draws one polyline per series into a 100x24 viewBox; values are scaled to max.
function drawSpark(svg, series, max) {
  const lines = series.map(({ values, cls }) => {
    const line = document.createElementNS(SVG_NS, 'polyline');
    if (cls) line.setAttribute('class', cls);
    const n = values.length;
    const pts = values.map((v, i) => {
      const x = n > 1 ? (i / (n - 1)) * 100 : 100;
      const y = 24 - (Math.min(max, Math.max(0, v ?? 0)) / max) * 24;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    });
    line.setAttribute('points', pts.join(' '));
    return line;
  });
  svg.replaceChildren(...lines);
}

function shortModel(m) {
  return m.replace(/^claude-/, '');
}

function level(pct) {
  return pct >= 85 ? 'high' : pct >= 60 ? 'mid' : 'low';
}

function readToken() {
  // Drop the retired ?t= access link from the address bar if a bookmark still has it.
  if (location.search) history.replaceState(null, '', location.pathname);
  return localStorage.getItem(TOKEN_KEY);
}

function showNotice(text) {
  const n = $('notice');
  n.textContent = text;
  n.hidden = !text;
}

function setStatus(state, label) {
  const s = $('status');
  s.dataset.state = state;
  s.textContent = label;
}

function renderClaude(c, now) {
  $('claude-activity').textContent = c.active
    ? 'Trabajando ahora'
    : c.lastActivity ? 'Última actividad ' + fmtAgo(now - c.lastActivity) : 'Sin actividad todavía';
  $('claude-activity').classList.toggle('live-dot', c.active);

  const tiles = $('claude-tiles');
  tiles.replaceChildren(
    ...[['Hoy', c.today], ['Últimas 5 h', c.last5h], ['7 días', c.last7d]].map(([label, t]) => {
      const tile = el('div', 'tile');
      tile.append(
        el('div', 'tile-label', label),
        el('div', 'tile-value', fmtTokens(t.total)),
        el('div', 'tile-sub', `${fmtTokens(t.output)} salida · ${t.messages} msj`),
      );
      return tile;
    }),
  );

  renderWindow(c.block, now);

  const max = Math.max(1, ...c.daily.map((d) => d.total));
  const days = ['Do', 'Lu', 'Ma', 'Mi', 'Ju', 'Vi', 'Sá'];
  $('daily').replaceChildren(
    ...c.daily.map((d, i) => {
      const bar = el('div', 'bar' + (i === c.daily.length - 1 ? ' today' : ''));
      const fill = el('div', 'bar-fill');
      fill.style.height = `calc(${(d.total / max) * 100}% - 34px)`;
      bar.title = `${new Date(d.date).toLocaleDateString()}: ${d.total.toLocaleString()} tokens`;
      bar.append(el('span', 'bar-value', d.total ? fmtTokens(d.total) : ''), fill, el('span', 'bar-label', days[new Date(d.date).getDay()]));
      return bar;
    }),
  );

  const models = $('models');
  if (!c.byModel.length) models.replaceChildren(el('li', 'empty', 'Sin uso en los últimos 7 días'));
  else {
    const top = c.byModel[0].total || 1;
    models.replaceChildren(
      ...c.byModel.map((m) => {
        const li = el('li', 'row');
        const share = el('div', 'row-share');
        const fill = el('span');
        fill.style.width = (m.total / top) * 100 + '%';
        share.append(fill);
        li.append(
          el('span', 'row-title', shortModel(m.model)),
          el('span', 'row-value', fmtTokens(m.total)),
          el('span', 'row-sub', `${fmtTokens(m.output)} salida · ${fmtTokens(m.cacheRead)} leídos de caché · ${m.messages} msj`),
          share,
        );
        return li;
      }),
    );
  }

  const sessions = $('sessions');
  if (!c.sessions.length) sessions.replaceChildren(el('li', 'empty', 'Sin sesiones en los últimos 7 días'));
  else {
    sessions.replaceChildren(
      ...c.sessions.map((s) => {
        const live = now - s.lastTs < 120000;
        const li = el('li', 'row' + (live ? ' current' : ''));
        const title = el('span', 'row-title', s.project || 'Proyecto desconocido');
        if (s.branch) title.append(' ', el('span', 'branch', s.branch));
        const when = live
          ? `Activa desde hace ${fmtDuration(now - s.firstTs)}`
          : `${fmtAgo(now - s.lastTs)} · duró ${fmtDuration(s.lastTs - s.firstTs)}`;
        li.append(
          title,
          el('span', 'row-value', fmtTokens(s.total)),
          el('span', 'row-sub' + (live ? ' live-dot' : ''), `${when} · ${shortModel(s.model)} · ${s.messages} msj`),
        );
        return li;
      }),
    );
  }
}

const RING_R = 50;
const RING_C = 2 * Math.PI * RING_R;
const LEVEL_COLORS = { low: 'var(--ok)', mid: 'var(--warn)', high: 'var(--bad)' };

// A circular gauge: track + arc, with a value and a label in the middle.
function makeRing(cls) {
  const wrap = el('figure', 'gauge' + (cls ? ' ' + cls : ''));
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 120 120');
  svg.setAttribute('aria-hidden', 'true');
  for (const c of ['g-track', 'g-fill']) {
    const circle = document.createElementNS(SVG_NS, 'circle');
    circle.setAttribute('class', c);
    circle.setAttribute('cx', '60');
    circle.setAttribute('cy', '60');
    circle.setAttribute('r', String(RING_R));
    svg.append(circle);
  }
  const center = el('div', 'g-center');
  center.append(el('strong'), el('span'));
  const box = el('div', 'g-box');
  box.append(svg, center);
  wrap.append(box, el('figcaption'));
  return wrap;
}

function setRing(wrap, { pct, value, label, caption, color }) {
  const fill = wrap.querySelector('.g-fill');
  const p = Math.min(100, Math.max(0, pct));
  fill.setAttribute('stroke-dasharray', `${(p / 100) * RING_C} ${RING_C}`);
  fill.style.stroke = color || LEVEL_COLORS[level(p)];
  wrap.querySelector('.g-center strong').textContent = value;
  wrap.querySelector('.g-center span').textContent = label;
  wrap.querySelector('figcaption').textContent = caption || '';
}

// Keeps one gauge per key inside a container, creating or removing as needed.
function syncRings(container, items, cls) {
  const byKey = new Map([...container.children].map((n) => [n.dataset.key, n]));
  const next = items.map((item) => {
    const node = byKey.get(item.key) || makeRing(cls);
    node.dataset.key = item.key;
    setRing(node, item);
    return node;
  });
  next.forEach((node, i) => { if (container.children[i] !== node) container.insertBefore(node, container.children[i] || null); });
  while (container.children.length > next.length) container.lastChild.remove();
}

function renderWindow(b, now) {
  const box = $('window');
  if (!b) {
    box.replaceChildren(el('p', 'muted', 'No hay ventana abierta. El próximo mensaje abre una nueva.'));
    return;
  }
  let ring = box.querySelector('.gauge');
  let info = box.querySelector('.window-info');
  if (!ring || !info) {
    ring = makeRing('window-ring');
    info = el('div', 'window-info');
    box.replaceChildren(ring, info);
  }
  const elapsed = ((now - b.start) / (b.end - b.start)) * 100;
  setRing(ring, {
    pct: elapsed,
    value: fmtDuration(b.minutesLeft * 60000).replace(' min', 'm').replace(' h ', 'h '),
    label: 'restante',
    color: 'var(--accent)',
  });

  const head = el('div', 'window-top');
  const used = el('div');
  used.append(el('div', 'tile-label', 'Usado hasta ahora'), el('div', 'window-value', fmtTokens(b.total)));
  head.append(used, el('div', 'window-reset', `Se reinicia a las ${fmtClock(b.end)}`));
  const stats = el('div', 'window-stats');
  for (const [label, value] of [
    ['Consumo', fmtTokens(b.tokensPerMin) + '/min'],
    ['Salida', fmtTokens(b.outputPerMin) + '/min'],
    ['A este ritmo', fmtTokens(b.projectedTotal)],
  ]) {
    const d = el('div', '', label);
    d.prepend(el('b', '', value));
    stats.append(d);
  }
  info.replaceChildren(head, stats);
}

function renderSystem(s) {
  $('host').textContent = s.hostname;
  $('pc-meta').textContent = `${s.cpu.cores} núcleos`;

  const memPct = (s.memory.used / s.memory.total) * 100;
  const gauges = [
    { key: 'cpu', pct: s.cpu.usage, value: s.cpu.usage + '%', label: 'CPU', caption: `${s.cpu.cores} núcleos` },
    { key: 'mem', pct: memPct, value: Math.round(memPct) + '%', label: 'Memoria', caption: `${fmtBytes(s.memory.used)} de ${fmtBytes(s.memory.total)}` },
  ];
  if (s.gpu) gauges.push({ key: 'gpu', pct: s.gpu.usage, value: s.gpu.usage + '%', label: 'GPU', caption: `${fmtBytes(s.gpu.memoryUsed)} VRAM` });
  syncRings($('gauges'), gauges);

  const cores = $('cores');
  if (cores.children.length !== s.cpu.perCore.length) cores.replaceChildren(...s.cpu.perCore.map(() => el('span')));
  s.cpu.perCore.forEach((p, i) => { cores.children[i].style.height = Math.max(2, p) + '%'; });

  const h = s.history || [];
  drawSpark($('load-spark'), [
    { values: h.map((x) => x.cpu), cls: 'cpu' },
    { values: h.map((x) => x.mem), cls: 'mem' },
    { values: h.map((x) => x.gpu), cls: 'gpu' },
  ], 100);

  $('net-block').hidden = !s.network;
  if (s.network) {
    $('net-rx').textContent = fmtRate(s.network.rxPerSec);
    $('net-tx').textContent = fmtRate(s.network.txPerSec);
    const rx = h.map((x) => x.rx);
    const tx = h.map((x) => x.tx);
    const peak = Math.max(1024, ...rx.map((v) => v ?? 0), ...tx.map((v) => v ?? 0));
    drawSpark($('net-spark'), [{ values: rx, cls: 'down' }, { values: tx, cls: 'up' }], peak);
  }

  syncRings($('disks'), s.disks.map((d) => {
    const pct = (d.used / d.total) * 100;
    return { key: d.name, pct, value: Math.round(pct) + '%', label: d.name, caption: `${fmtBytes(d.total - d.used)} libres` };
  }), 'small');

  const p = s.processes;
  const facts = [
    ['Encendida', fmtUptime(s.uptime)],
    ['Procesos', p.count ?? '–'],
    ['Procesos de Claude', p.claude.count ?? '–'],
    ['Memoria de Claude', p.claude.memory != null ? fmtBytes(p.claude.memory) : '–'],
  ];
  $('facts').replaceChildren(
    ...facts.map(([k, v]) => {
      const d = el('div');
      d.append(el('dt', '', k), el('dd', '', String(v)));
      return d;
    }),
  );
}

let token = readToken();
let lastOk = 0;
let timer = 0;

function schedule(ms) {
  clearTimeout(timer);
  timer = setTimeout(poll, ms);
}

function showLogin(message) {
  clearTimeout(timer);
  token = null;
  localStorage.removeItem(TOKEN_KEY);
  document.body.classList.add('locked');
  $('login').hidden = false;
  $('login-error').textContent = message || '';
  setStatus('offline', 'Bloqueado');
  $('updated').textContent = 'Inicia sesión para ver tu PC';
  $('password').focus();
}

function hideLogin() {
  document.body.classList.remove('locked');
  $('login').hidden = true;
  $('password').value = '';
  $('login-error').textContent = '';
}

$('login').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const button = $('login').querySelector('button');
  button.disabled = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('password').value }),
    });
    if (res.status === 429) {
      const { retryAfter } = await res.json();
      $('login-error').textContent = `Demasiados intentos. Vuelve a probar en ${Math.ceil(retryAfter / 60)} min.`;
      return;
    }
    if (res.status === 401) {
      $('login-error').textContent = 'Contraseña incorrecta.';
      $('password').select();
      return;
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    token = (await res.json()).token;
    localStorage.setItem(TOKEN_KEY, token);
    hideLogin();
    schedule(0);
  } catch {
    $('login-error').textContent = 'No se puede conectar con la PC. ¿Está encendido el servidor?';
  } finally {
    button.disabled = false;
  }
});

$('logout').addEventListener('click', async () => {
  const old = token;
  showLogin();
  try {
    await fetch('/api/logout', { method: 'POST', headers: { 'x-panel-token': old || '' } });
  } catch {
    // the session expires on its own if the PC is unreachable
  }
});

async function poll() {
  if (!token) {
    showLogin();
    return;
  }
  try {
    const res = await fetch('/api/stats', { headers: { 'x-panel-token': token }, cache: 'no-store' });
    if (res.status === 401) {
      showLogin('Tu sesión terminó. Vuelve a iniciar sesión.');
      return;
    }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    renderClaude(data.claude, data.now);
    renderSystem(data.system);
    lastOk = Date.now();
    setStatus('live', 'En vivo');
    showNotice('');
    $('updated').textContent = 'Actualizado a las ' + new Date(data.now).toLocaleTimeString();
  } catch {
    setStatus('offline', 'Sin conexión');
    $('updated').textContent = lastOk ? 'Última actualización ' + fmtAgo(Date.now() - lastOk) : 'No se puede conectar con la PC';
  }
  if (token) schedule(document.hidden ? POLL_MS * 5 : POLL_MS);
}

document.addEventListener('visibilitychange', () => { if (!document.hidden && token) schedule(0); });
poll();
