'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTasklist } = require('../lib/system');

test('parses tasklist CSV with localized memory separators', () => {
  const out = '"claude.exe","1234","Console","1","245.120 K"\r\n"node.exe","88","Console","1","1,024 K"\r\nINFO: junk\r\n';
  assert.deepEqual(parseTasklist(out), [
    { name: 'claude.exe', memory: 245120 * 1024 },
    { name: 'node.exe', memory: 1024 * 1024 },
  ]);
});

const { parseNetstat, parseTypeperfGpu, createRing } = require('../lib/system');

test('reads received and sent bytes from localized netstat -e output', () => {
  const out = 'Estadísticas de interfaz\r\n\r\n      Recibidos   Enviados\r\n\r\nBytes        603113226       784651810\r\nPaquetes      17468240         2765900\r\n';
  assert.deepEqual(parseNetstat(out), { rx: 603113226, tx: 784651810 });
  assert.equal(parseNetstat('garbage'), null);
});

test('GPU usage is the busiest engine type per adapter, summed across processes', () => {
  const h = (pid, eng) => String.raw`"\\PC\GPU Engine(pid_${pid}_luid_0x0_0xDB25_phys_0_eng_0_engtype_${eng})\Utilization Percentage"`;
  const mem = String.raw`"\\PC\GPU Adapter Memory(luid_0x0_0xDB25_phys_0)\Dedicated Usage"`;
  const out = [
    `"(PDH-CSV 4.0)",${h(1, '3D')},${h(2, '3D')},${h(3, 'VideoDecode')},${mem}`,
    '"11/26/2026 21:07:03.184","20.5","15.0","50.0","1073741824"',
    'Se está saliendo, espere...',
  ].join('\r\n');
  assert.deepEqual(parseTypeperfGpu(out), { usage: 50, memoryUsed: 1073741824 });
  assert.equal(parseTypeperfGpu('nothing'), null);
});

test('ring keeps only the most recent samples', () => {
  const r = createRing(3);
  [1, 2, 3, 4].forEach((v) => r.push(v));
  assert.deepEqual(r.values(), [2, 3, 4]);
});
