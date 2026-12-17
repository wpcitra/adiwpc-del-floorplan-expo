// Kunci jadi 1 Unit (AGENTS.md §50): booths locked together (boothData.mergeLock, e.g. an L shape) are one booth:
// always drawn merged, counted once, booked / billed / released as a whole. Booth rows and prices stay per booth.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, boothObject, createPublishedFloorplan } from './helpers.js';
import { computeMergeGroups } from '../../shared/boothGroups.js';

let s;
const FP = 'FP-TEST-KUNCI';
const lock = { mergeLock: 'LK-test1' };
// L shape: K-01 | K-02 on top, K-03 below K-01; X-01 stands alone
const objects = () => [
  boothObject('K-01', { left: 0, top: 0, price: 12000000, extra: lock }),
  boothObject('K-02', { left: 60, top: 0, price: 12000000, extra: lock }),
  boothObject('K-03', { left: 0, top: 60, price: 10000000, extra: lock }),
  boothObject('X-01', { left: 600, top: 0, price: 9000000 })
];
const stats = async () => (await s.api('GET', `/stats?projectId=${FP}`, undefined, { as: 'superadmin' })).body.stats;
const booths = async () => (await s.api('GET', `/floorplan/${FP}`, undefined, { as: 'superadmin' })).body.floorplan.booths;

before(async () => {
  s = await startServer();
  await createPublishedFloorplan(s.api, FP, objects());
});
after(async () => { await s?.stop(); });

test('computeMergeGroups: booth terkunci selalu satu grup, apa pun statusnya, tidak pernah tampil terpisah', () => {
  const sq = (x, y) => [{ x, y }, { x: x + 60, y }, { x: x + 60, y: y + 60 }, { x, y: y + 60 }];
  const { groups } = computeMergeGroups([
    { key: 'a', code: 'A', status: 'available', exhibitorId: '', poly: sq(0, 0), lock: 'L1', separate: true },
    { key: 'b', code: 'B', status: 'available', exhibitorId: '', poly: sq(60, 0), lock: 'L1' },
    { key: 'c', code: 'C', status: 'available', exhibitorId: '', poly: sq(0, 60) } // touching but not locked
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].codes, ['A', 'B']);
  assert.equal(groups[0].locked, 'L1');
  assert.equal(groups[0].separate, false);
  assert.equal(groups[0].status, 'available');
});

test('Dashboard menghitung unit terkunci sebagai 1 booth', async () => {
  console.log('DBGST', JSON.stringify((await s.api('GET', `/stats?projectId=${FP}`, undefined, { as: 'superadmin' })).body.stats).slice(0,300));
  const st = await stats();
  assert.equal(st.totalBooths, 2);
  assert.equal(st.availableBooths ?? st.available, 2);
});

test('pengunjung memesan satu bagian: seluruh unit ikut dibooking', async () => {
  const r = await s.api('POST', '/orders/checkout', {
    floorplanId: FP, boothCodes: ['K-02'], fullName: 'Rina', brandName: 'SOFNIPRIVE', brandCategory: 'Fashion',
    phone: '081234567890', bookingType: 'booking', paymentType: 'full'
  });
  assert.equal(r.status, 200, r.text);
  const rows = await booths();
  for (const code of ['K-01', 'K-02', 'K-03']) {
    const b = rows.find(x => x.code === code);
    assert.equal(b.status, 'reserved', code);
    assert.equal(b.owner_name, 'SOFNIPRIVE', code);
  }
  assert.equal(rows.find(x => x.code === 'X-01').status, 'available');
  const st = await stats();
  assert.equal(st.totalBooths, 2);
  assert.equal(st.reservedBooths ?? st.reserved, 1);
  // the public view keeps the lock (the Live page draws and selects the unit with it)
  const pub = await s.api('GET', `/floorplan/${FP}`);
  const k1 = pub.body.floorplan.canvas_fabric_json?.objects?.find?.(o => o.boothData?.code === 'K-01')
    || JSON.parse(pub.body.floorplan.canvas_fabric_json || '{"objects":[]}').objects.find(o => o.boothData?.code === 'K-01');
  assert.equal(k1.boothData.mergeLock, 'LK-test1');
});

test('Buat Invoice pada satu bagian menagih seluruh unit dalam 1 invoice', async () => {
  const r = await s.api('POST', '/booth-actions/invoice', { floorplanId: FP, boothCode: 'K-03' }, { as: 'sales' });
  assert.equal(r.status, 200, r.text);
  const inv = r.body.invoice;
  assert.equal(inv.booth_code, 'K-01+K-02+K-03');
  assert.equal(Number(inv.subtotal), 34000000);
  assert.deepEqual(inv.items.map(i => i.boothCode), ['K-01', 'K-02', 'K-03']);
  for (const code of ['K-01', 'K-02']) {
    const sum = await s.api('GET', `/booth-actions/summary?floorplanId=${FP}&boothCode=${code}`, undefined, { as: 'sales' });
    assert.deepEqual(sum.body.invoices.map(i => i.invoice_number), [inv.invoice_number], code);
  }
  const again = await s.api('POST', '/booth-actions/invoice', { floorplanId: FP, boothCode: 'K-01' }, { as: 'sales' });
  assert.equal(again.status, 409);
});

test('Lepas Tenant satu bagian melepas seluruh unit', async () => {
  const r = await s.api('POST', '/orders/detach-tenant', { floorplanId: FP, boothCode: 'K-01', force: true }, { as: 'superadmin' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.body.unitCodes, ['K-01', 'K-02', 'K-03']);
  const rows = await booths();
  for (const code of ['K-01', 'K-02', 'K-03']) {
    const b = rows.find(x => x.code === code);
    assert.equal(b.status, 'available', code);
    assert.equal(b.owner_name || '', '', code);
  }
  const invs = (await s.api('GET', `/invoices?floorplanId=${FP}`, undefined, { as: 'finance' })).body.invoices;
  assert.ok(invs.every(i => i.payment_status === 'CANCELED'), JSON.stringify(invs.map(i => [i.booth_code, i.payment_status])));
});

test('rencana DP: Invoice DP dari "Buat Invoice" mencakup seluruh unit', async () => {
  const r = await s.api('POST', '/orders/checkout', {
    floorplanId: FP, boothCodes: ['K-03'], fullName: 'Dewi', brandName: 'OORJA', brandCategory: 'Fashion', phone: '081234567891',
    bookingType: 'booking', deferInvoice: true, source: 'admin', paymentType: 'dp', downPaymentPercent: 30, applyTax: false
  }, { as: 'sales' });
  assert.equal(r.status, 200, r.text);
  const inv = await s.api('POST', '/booth-actions/invoice', { floorplanId: FP, boothCode: 'K-01' }, { as: 'sales' });
  assert.equal(inv.status, 200, inv.text);
  assert.equal(inv.body.invoice.invoice_kind, 'dp');
  assert.equal(inv.body.invoice.booth_code, 'K-01+K-02+K-03');
  assert.equal(Number(inv.body.invoice.total_amount), Math.round(34000000 * 0.3));
});
