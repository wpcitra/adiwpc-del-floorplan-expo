#!/usr/bin/env node
// MCP server (stdio, no dependencies): read-only window on the Floorplan server data (AGENTS.md §51).
// It only calls GET /api/readonly/* with a read-only token; personal data is already masked by the server.
// Env: FLOORPLAN_URL (e.g. https://your-domain.up.railway.app or http://localhost:5001), FLOORPLAN_READONLY_TOKEN.
import readline from 'node:readline';

const BASE = String(process.env.FLOORPLAN_URL || 'http://localhost:5001').replace(/\/+$/, '');
const TOKEN = String(process.env.FLOORPLAN_READONLY_TOKEN || '');

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });
const bool = (description) => ({ type: 'boolean', description });
const TOOLS = [
  { name: 'server_health', path: '/health', description: 'Status server dan waktu backup terakhir.', props: {} },
  { name: 'daftar_project', path: '/projects', description: 'Daftar project / denah (id, judul, status, slug).', props: {} },
  { name: 'ringkasan', path: '/summary', description: 'Jumlah booth per status, uang invoice booth dan invoice fasilitas (terpisah), pengajuan fasilitas per status. Tanpa project = semua.', props: { project: str('id project (opsional)') } },
  { name: 'daftar_invoice', path: '/invoices', description: 'Invoice (nomor, jenis, booth, perusahaan, status, subtotal, diskon, PPN, total, dibayar).', props: { project: str('id project'), kind: str('dp | settlement | full | facility'), status: str('PAID | PARTIAL | UNPAID | PENDING | CANCELED'), q: str('nomor invoice / booth / perusahaan'), includeDeleted: bool('termasuk invoice di tempat sampah'), limit: num('maks 500') } },
  { name: 'daftar_pengajuan_fasilitas', path: '/facility-requests', description: 'Pengajuan fasilitas beserta invoice-nya (total pengajuan vs total invoice, PPN, status bayar).', props: { status: str('PENDING | APPROVED | INVOICED | COMPLETED | REJECTED'), q: str('booth / perusahaan'), includeDeleted: bool('termasuk yang dihapus'), limit: num('maks 500') } },
  { name: 'daftar_booth', path: '/booths', description: 'Booth: nomor, status, tenant, kategori, harga, diskon, ukuran.', props: { project: str('id project'), status: str('available | reserved | sold | maintenance'), q: str('nomor booth / nama tenant'), limit: num('maks 500') } },
  { name: 'daftar_tenant', path: '/tenants', description: 'Booking tenant (nomor WhatsApp dan nama PIC DISAMARKAN): booth, perusahaan, status, rencana bayar, total, nomor invoice.', props: { project: str('id project'), q: str('perusahaan / booth'), limit: num('maks 500') } },
  { name: 'log_aktivitas', path: '/audit', description: 'Log aktivitas terbaru (tanpa IP dan detail permintaan).', props: { category: str('mis. Invoice, Fasilitas, Booth'), q: str('kata kunci'), limit: num('maks 500') } }
];

async function callTool(tool, args) {
  if (!TOKEN) return { isError: true, content: [{ type: 'text', text: 'FLOORPLAN_READONLY_TOKEN belum diisi di konfigurasi MCP.' }] };
  const qs = new URLSearchParams(Object.entries(args || {}).filter(([k, v]) => k in tool.props && v !== undefined && v !== '' && v !== null).map(([k, v]) => [k, String(v)]));
  try {
    const res = await fetch(`${BASE}/api/readonly${tool.path}${qs.size ? `?${qs}` : ''}`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) return { isError: true, content: [{ type: 'text', text: `Server menjawab HTTP ${res.status}${res.status === 401 ? ' (token salah)' : res.status === 404 ? ' (READONLY_API_TOKEN belum diisi di server)' : ''}.` }] };
    return { content: [{ type: 'text', text: JSON.stringify(await res.json()) }] };
  } catch (e) {
    return { isError: true, content: [{ type: 'text', text: `Server tidak dapat dihubungi (${BASE}).` }] };
  }
}

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);

async function handle(req) {
  const { id, method, params } = req;
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'floorplan-readonly', version: '1.0.0' } } });
  }
  if (method === 'tools/list') {
    return send({ id, result: { tools: TOOLS.map(t => ({ name: t.name, description: t.description, inputSchema: { type: 'object', properties: t.props }, annotations: { readOnlyHint: true } })) } });
  }
  if (method === 'tools/call') {
    const tool = TOOLS.find(t => t.name === params?.name);
    if (!tool) return send({ id, error: { code: -32602, message: `Tool tidak dikenal: ${params?.name}` } });
    return send({ id, result: await callTool(tool, params?.arguments) });
  }
  if (method === 'ping') return send({ id, result: {} });
  if (id !== undefined) send({ id, error: { code: -32601, message: `Method tidak didukung: ${method}` } });
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let req;
  try { req = JSON.parse(line); } catch (e) { return; }
  handle(req).catch(e => { if (req.id !== undefined) send({ id: req.id, error: { code: -32603, message: String(e.message || e) } }); });
});
