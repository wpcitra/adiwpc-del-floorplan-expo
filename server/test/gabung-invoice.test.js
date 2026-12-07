// Gabungkan Invoice (AGENTS.md §49): booths shown as one merged booth but billed separately get one invoice; the
// oldest invoice is kept, the others are canceled and point to it, discounts and money received are kept.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, boothObject, createPublishedFloorplan } from './helpers.js';

let s;
const FP = 'FP-TEST-GABUNG';
// G-01..G-03 touch each other (one tenant), H-01 + H-02 touch (another tenant, both paid in full)
const objects = () => [
  boothObject('G-01', { left: 0, top: 0, price: 15000000 }),
  boothObject('G-02', { left: 60, top: 0, price: 45000000 }),
  boothObject('G-03', { left: 120, top: 0, price: 10000000 }),
  boothObject('H-01', { left: 0, top: 400, price: 20000000 }),
  boothObject('H-02', { left: 60, top: 400, price: 20000000 })
];
const book = (code, brand, extra = {}) => s.api('POST', '/orders/checkout', {
  floorplanId: FP, boothCodes: [code], fullName: 'Siti', brandName: brand, phone: '081228744443', bookingType: 'booking', taxMethod: 'none', ...extra
}, { as: 'superadmin' });
const invoices = async () => (await s.api('GET', `/invoices?floorplanId=${FP}`, undefined, { as: 'finance' })).body.invoices;
const liveOf = async (code) => (await invoices()).find(i => i.booth_code === code && i.payment_status !== 'CANCELED');
const setStatus = (id, body) => s.api('POST', `/invoices/${id}/status`, body, { as: 'finance' });

before(async () => {
  s = await startServer();
  await createPublishedFloorplan(s.api, FP, objects());
  for (const [code, brand, extra] of [['G-01', 'OORJA'], ['G-02', 'OORJA'], ['G-03', 'OORJA', { deferInvoice: true }], ['H-01', 'Hikmah'], ['H-02', 'Hikmah']]) {
    const r = await book(code, brand, extra);
    assert.equal(r.status, 200, r.text);
  }
  // discounts on the invoices (Manajemen Invoice), then partial payments
  const d1 = await s.api('POST', '/booth-actions/discount', { floorplanId: FP, boothCode: 'G-01', discountType: 'nominal', discountValue: 1000000, discountReason: 'loyal' }, { as: 'finance' });
  assert.equal(d1.status, 200, d1.text);
  assert.equal((await setStatus((await liveOf('G-01')).id, { status: 'PARTIAL', paidAmount: 2500000 })).status, 200);
  assert.equal((await setStatus((await liveOf('G-02')).id, { status: 'PARTIAL', paidAmount: 7500000 })).status, 200);
  assert.equal((await setStatus((await liveOf('H-01')).id, { status: 'PAID' })).status, 200);
  assert.equal((await setStatus((await liveOf('H-02')).id, { status: 'PAID' })).status, 200);
});
after(async () => { await s?.stop(); });

test('daftar booth gabungan dengan invoice terpisah: hanya Keuangan / Super Admin', async () => {
  assert.equal((await s.api('GET', `/invoices/merge-candidates?floorplanId=${FP}`, undefined, { as: 'sales' })).status, 403);
  const r = await s.api('GET', `/invoices/merge-candidates?floorplanId=${FP}`, undefined, { as: 'finance' });
  assert.equal(r.status, 200, r.text);
  const g = r.body.groups.find(x => x.boothCode === 'G-01+G-02+G-03');
  assert.ok(g, JSON.stringify(r.body.groups));
  assert.equal(g.blocked, null);
  assert.equal(g.invoices.length, 2);
  assert.deepEqual(g.unbilled.map(u => u.code), ['G-03']);
  assert.equal(g.result.total, 14000000 + 45000000 + 10000000);
  assert.equal(g.result.paid, 10000000);
  assert.equal(g.result.status, 'PARTIAL');
  assert.ok(r.body.groups.find(x => x.boothCode === 'H-01+H-02'));
});

test('gabungkan: satu invoice (nomor tertua), diskon & uang diterima tetap, invoice lain batal dan menunjuk ke sana', async () => {
  const first = await liveOf('G-01');
  const second = await liveOf('G-02');
  assert.equal((await s.api('POST', '/invoices/merge-group', { floorplanId: FP, boothCodes: ['G-01'] }, { as: 'sales' })).status, 403);
  const r = await s.api('POST', '/invoices/merge-group', { floorplanId: FP, boothCodes: ['G-02'] }, { as: 'finance' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.invoiceNumber, first.invoice_number);

  const all = await invoices();
  const merged = all.find(i => i.id === first.id);
  assert.equal(merged.booth_code, 'G-01+G-02+G-03');
  assert.equal(merged.subtotal, 70000000);
  assert.equal(merged.discount_amount, 1000000);
  assert.equal(merged.total_amount, 69000000);
  assert.equal(merged.paid_amount, 10000000);
  assert.equal(merged.remaining_amount, 59000000);
  assert.equal(merged.payment_status, 'PARTIAL');
  assert.deepEqual(merged.items.map(it => it.boothCode), ['G-01', 'G-02', 'G-03']);
  const old = all.find(i => i.id === second.id);
  assert.equal(old.payment_status, 'CANCELED');
  assert.equal(old.merged_into_id, first.id);
  assert.equal(all.filter(i => i.payment_status !== 'CANCELED' && /G-/.test(i.booth_code)).length, 1);

  // the merged-away invoice cannot be reactivated (its payment now lives on the kept invoice)
  const re = await setStatus(second.id, { status: 'PARTIAL', paidAmount: 7500000 });
  assert.equal(re.status, 409);
  assert.equal(re.body.code, 'INVOICE_MERGED');

  // booths keep their tenant and status; the booking without invoice now points to the invoice
  const fp = (await s.api('GET', `/floorplan/${FP}`, undefined, { as: 'superadmin' })).body.floorplan;
  for (const code of ['G-01', 'G-02', 'G-03']) {
    const b = fp.booths.find(x => x.code === code);
    assert.equal(b.status, 'reserved');
    assert.equal(b.owner_name, 'OORJA');
  }
  const g3 = await s.api('GET', `/booth-actions/summary?floorplanId=${FP}&boothCode=G-03`, undefined, { as: 'sales' });
  assert.deepEqual(g3.body.invoices.map(i => i.invoice_number), [first.invoice_number]);
  assert.equal(g3.body.actions.invoice.label, 'Lihat Invoice');

  // nothing left to merge for that group
  const again = await s.api('POST', '/invoices/merge-group', { floorplanId: FP, boothCodes: ['G-01'] }, { as: 'finance' });
  assert.equal(again.status, 409);
});

test('dua invoice lunas digabung tetap Lunas, booth Sold', async () => {
  const r = await s.api('POST', '/invoices/merge-group', { floorplanId: FP, boothCodes: ['H-01', 'H-02'] }, { as: 'superadmin' });
  assert.equal(r.status, 200, r.text);
  const merged = (await invoices()).find(i => i.invoice_number === r.body.invoiceNumber);
  assert.equal(merged.payment_status, 'PAID');
  assert.equal(merged.total_amount, 40000000);
  assert.equal(merged.paid_amount, 40000000);
  const fp = (await s.api('GET', `/floorplan/${FP}`, undefined, { as: 'superadmin' })).body.floorplan;
  assert.equal(fp.booths.find(b => b.code === 'H-02').status, 'sold');
  const left = await s.api('GET', `/invoices/merge-candidates?floorplanId=${FP}`, undefined, { as: 'finance' });
  assert.equal(left.body.groups.length, 0);
});

test('booth yang tidak bergabung ditolak', async () => {
  const r = await s.api('POST', '/invoices/merge-group', { floorplanId: FP, boothCodes: ['G-01', 'H-01'] }, { as: 'finance' });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'NOT_MERGED');
});
