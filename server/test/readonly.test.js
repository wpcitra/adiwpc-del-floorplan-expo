// API baca-saja + server MCP (AGENTS.md §51): token, hanya GET, data pribadi disamarkan, tanpa rahasia.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, boothObject, createPublishedFloorplan } from './helpers.js';

const TOKEN = 'token-baca-saja-untuk-tes-0123456789abcdef';
const FP = 'FP-TEST-RO';
const MCP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../mcp/floorplan-readonly.mjs');
let s;
let off;

const get = (srv, url, token = TOKEN) => fetch(`${srv.base}/readonly${url}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

before(async () => {
  s = await startServer({ READONLY_API_TOKEN: TOKEN });
  off = await startServer();
  await createPublishedFloorplan(s.api, FP, [boothObject('A-01', { left: 0, top: 0 }), boothObject('A-02', { left: 300, top: 0 })]);
  const r = await s.api('POST', '/orders/checkout', { floorplanId: FP, boothCodes: ['A-01'], fullName: 'Budi Santoso', brandName: 'Kopi Satu', brandCategory: 'F&B', phone: '081234567890', bookingType: 'booking' }, { as: 'superadmin' });
  assert.equal(r.status, 200, r.text);
});
after(async () => { await s?.stop(); await off?.stop(); });

test('tanpa token di server: 404 (jendela baca tertutup); token salah / kosong: 401', async () => {
  assert.equal((await get(off, '/health')).status, 404);
  assert.equal((await get(s, '/health', null)).status, 401);
  assert.equal((await get(s, '/health', 'salah')).status, 401);
  assert.equal((await get(s, '/health')).status, 200);
});

test('hanya GET: tulis ditolak', async () => {
  const post = await fetch(`${s.base}/readonly/invoices`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{}' });
  assert.ok([401, 405].includes(post.status));
});

test('invoice, booth, ringkasan terbaca; fasilitas dan booth dipisah', async () => {
  const inv = await (await get(s, `/invoices?project=${FP}`)).json();
  assert.equal(inv.invoices.length, 1);
  assert.equal(inv.invoices[0].company, 'Kopi Satu');
  const sum = await (await get(s, `/summary?project=${FP}`)).json();
  assert.equal(sum.boothInvoices.invoices, 1);
  assert.equal(sum.facilityInvoices.invoices, 0);
  const booths = await (await get(s, `/booths?project=${FP}&status=reserved`)).json();
  assert.deepEqual(booths.booths.map(b => b.code), ['A-01']);
});

test('data pribadi disamarkan dan tidak ada rahasia di jawaban mana pun', async () => {
  const tenants = await get(s, `/tenants?project=${FP}`);
  const text = await tenants.text();
  assert.ok(!text.includes('081234567890') && !text.includes('Budi'), 'telepon dan nama PIC tidak utuh');
  assert.match(text, /\*\*\*\*7890/);
  assert.match(text, /B\*\*\* S\*\*\*/);
  for (const url of ['/projects', '/audit', '/invoices', '/facility-requests', '/booths']) {
    const body = await (await get(s, url)).text();
    assert.ok(!/password|token_hash|sk-ant|081234567890/i.test(body), `${url} bersih`);
  }
});

test('pembacaan tercatat di log aktivitas (tanpa isi jawaban)', async () => {
  const log = (await s.api('GET', '/audit-logs?limit=50', undefined, { as: 'superadmin' })).text;
  assert.match(log, /Baca data \(MCP\)/);
});

// ---- the MCP server itself, over stdio ----
function mcpSession(env) {
  const child = spawn(process.execPath, [MCP], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      pending.get(msg.id)?.(msg);
    }
  });
  let n = 0;
  const rpc = (method, params) => new Promise(resolve => { const id = ++n; pending.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  return { rpc, close: () => child.kill() };
}

test('MCP: initialize, daftar tool (semua readOnly), panggil tool membaca server', async () => {
  const m = mcpSession({ FLOORPLAN_URL: s.base.replace(/\/api$/, ''), FLOORPLAN_READONLY_TOKEN: TOKEN });
  try {
    const init = await m.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'tes', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'floorplan-readonly');
    const list = await m.rpc('tools/list', {});
    assert.ok(list.result.tools.length >= 8 && list.result.tools.every(t => t.annotations.readOnlyHint));
    const call = await m.rpc('tools/call', { name: 'daftar_booth', arguments: { project: FP, status: 'reserved' } });
    assert.ok(!call.result.isError, JSON.stringify(call));
    assert.deepEqual(JSON.parse(call.result.content[0].text).booths.map(b => b.code), ['A-01']);
    const bad = await m.rpc('tools/call', { name: 'hapus_semua', arguments: {} });
    assert.ok(bad.error);
  } finally { m.close(); }
});

test('MCP: token salah dijelaskan, bukan crash', async () => {
  const m = mcpSession({ FLOORPLAN_URL: s.base.replace(/\/api$/, ''), FLOORPLAN_READONLY_TOKEN: 'salah' });
  try {
    await m.rpc('initialize', {});
    const call = await m.rpc('tools/call', { name: 'ringkasan', arguments: {} });
    assert.equal(call.result.isError, true);
    assert.match(call.result.content[0].text, /token salah/);
  } finally { m.close(); }
});
