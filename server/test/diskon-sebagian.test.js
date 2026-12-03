// Discount and partly paid invoices (AGENTS.md §48): a discount given after a partial payment reaches the invoice, a
// document never mixes the booth's discount with the invoice's own amounts, and a Studio page opened before the
// discount was given never erases it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { discountKeyOf } from '../../shared/boothDiscount.js';
import { startServer, boothObject, createPublishedFloorplan } from './helpers.js';

let s;
const FP = 'FP-TEST-SEBAGIAN';
const PRICE = 9700000;
const CODES = ['P-01', 'P-02', 'P-03', 'P-04', 'P-05', 'P-06'];
const objects = (extra = {}) => CODES.map((code, i) => boothObject(code, { left: i * 400, top: 0, price: PRICE, extra: extra[code] }));
const NO_DISCOUNT = { discountType: 'nominal', discountValue: 0, discountAmount: 0, discountReason: '', discountBase: discountKeyOf() };

const invoiceOf = async (code) => (await s.api('GET', `/invoices?floorplanId=${FP}`, undefined, { as: 'finance' })).body.invoices
  .find(i => i.booth_code === code && i.payment_status !== 'CANCELED');
const boothOf = async (code) => (await s.api('GET', `/floorplan/${FP}`, undefined, { as: 'superadmin' })).body.floorplan.booths.find(b => b.code === code);
const canvasOf = async (code) => (await s.api('GET', `/floorplan/${FP}`, undefined, { as: 'superadmin' })).body.floorplan.canvas_fabric_json.objects
  .find(o => o.boothData?.code === code).boothData;
const pay = (id, paidAmount) => s.api('POST', `/invoices/${id}/status`, { status: 'PARTIAL', paidAmount }, { as: 'finance' });
const giveDiscount = (code, value) => s.api('POST', '/booth-actions/discount', { floorplanId: FP, boothCode: code, discountType: 'nominal', discountValue: value, discountReason: 'disc' }, { as: 'sales' });
const save = (extra) => s.api('POST', '/floorplan/save', {
  id: FP, eventId: `EVT-${FP}`, title: `Tes ${FP}`, status: 'published', fabricJson: { version: '7.0.0', objects: objects(extra) }
}, { as: 'operations' });

before(async () => {
  s = await startServer();
  await createPublishedFloorplan(s.api, FP, objects());
  for (const code of CODES) {
    const r = await s.api('POST', '/orders/checkout', { floorplanId: FP, boothCodes: [code], fullName: 'Hakim', brandName: `Brand ${code}`, phone: '081234567890', bookingType: 'booking', taxMethod: 'none' }, { as: 'superadmin' });
    assert.equal(r.status, 200, r.text);
  }
});
after(async () => { await s?.stop(); });

test('diskon setelah bayar sebagian: total dan sisa turun, uang yang diterima tetap (kasus HC46)', async () => {
  await pay((await invoiceOf('P-01')).id, 7000000);
  const r = await giveDiscount('P-01', 700000);
  assert.equal(r.status, 200, r.text);
  const inv = await invoiceOf('P-01');
  assert.equal(inv.tax_view.subtotal, 9700000, 'bukan 10.400.000');
  assert.equal(inv.tax_view.discount, 700000);
  assert.equal(inv.total_amount, 9000000);
  assert.equal(inv.paid_amount, 7000000);
  assert.equal(inv.remaining_amount, 2000000);
  assert.equal(inv.payment_status, 'PARTIAL');
  assert.equal(inv.contract.total, 9000000);
});

test('diskon yang membuat tagihan sama dengan uang diterima: invoice Lunas', async () => {
  await pay((await invoiceOf('P-02')).id, 9000000);
  assert.equal((await giveDiscount('P-02', 700000)).status, 200);
  const inv = await invoiceOf('P-02');
  assert.equal(inv.payment_status, 'PAID');
  assert.equal(inv.paid_amount, 9000000);
  assert.equal(inv.remaining_amount, 0);
  assert.equal((await boothOf('P-02')).status, 'sold');
});

test('diskon yang membuat tagihan lebih kecil dari uang diterima ditolak, tidak ada yang berubah', async () => {
  await pay((await invoiceOf('P-03')).id, 9500000);
  for (const r of [
    await giveDiscount('P-03', 700000),
    await s.api('POST', '/invoices/sync-booth-discount', { floorplanId: FP, boothCode: 'P-03', price: PRICE, discountType: 'nominal', discountValue: 700000, discountReason: 'disc' }, { as: 'finance' })
  ]) {
    assert.equal(r.status, 409, r.text);
    assert.equal(r.body.code, 'DISCOUNT_BELOW_PAID');
  }
  assert.equal((await boothOf('P-03')).discount_amount, 0);
  const inv = await invoiceOf('P-03');
  assert.equal(inv.total_amount, PRICE);
  assert.equal(inv.contract.total, PRICE);
});

test('Studio yang dibuka sebelum diskon diberikan tidak menghapus diskon saat menyimpan denah', async () => {
  await pay((await invoiceOf('P-04')).id, 1000000);
  assert.equal((await giveDiscount('P-04', 700000)).status, 200);
  for (const stale of [NO_DISCOUNT, undefined]) { // a current page, and an older page that sends no discountBase
    const r = await save({ 'P-04': stale });
    assert.equal(r.status, 200, r.text);
    const b = await boothOf('P-04');
    assert.equal(b.discount_amount, 700000);
    assert.equal(b.discount_reason, 'disc');
    const c = await canvasOf('P-04');
    assert.equal(c.discountAmount, 700000, 'kanvas yang tersimpan ikut diskon terbaru');
    assert.equal(c.discountBase, undefined, 'penanda halaman tidak disimpan');
    assert.equal((await invoiceOf('P-04')).total_amount, 9000000);
  }
});

test('diskon yang memang dihapus di Studio tetap terhapus dan invoice mengikuti', async () => {
  assert.equal((await giveDiscount('P-05', 500000)).status, 200);
  const r = await save({ 'P-05': { ...NO_DISCOUNT, discountBase: discountKeyOf({ discountValue: 500000, discountAmount: 500000, discountReason: 'disc' }) } });
  assert.equal(r.status, 200, r.text);
  assert.equal((await boothOf('P-05')).discount_amount, 0);
  assert.equal((await invoiceOf('P-05')).total_amount, PRICE);
});

test('invoice lunas tanpa diskon tidak meminjam diskon booth', async () => {
  await s.api('POST', `/invoices/${(await invoiceOf('P-06')).id}/status`, { status: 'PAID' }, { as: 'finance' });
  await save({ 'P-06': { discountType: 'nominal', discountValue: 700000, discountAmount: 700000, discountBase: discountKeyOf() } });
  const inv = await invoiceOf('P-06');
  assert.equal(inv.discount_amount, 0);
  assert.equal(inv.tax_view.subtotal, PRICE);
  assert.equal(inv.total_amount, PRICE);
});

test('perubahan diskon mengubah sidik jari booth, sehingga Studio yang terbuka ikut memuatnya', async () => {
  const version = async () => (await s.api('GET', `/floorplan/${FP}/booth-version`, undefined, { as: 'operations' })).body.version;
  const v1 = await version();
  assert.equal((await giveDiscount('P-05', 600000)).status, 200);
  assert.notEqual(await version(), v1);
});
