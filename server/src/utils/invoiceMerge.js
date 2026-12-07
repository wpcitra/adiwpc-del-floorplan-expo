import db from '../db.js';
import { computeFloorplanMergeGroups } from './boothMergeGroups.js';
import { contractItems, getContractInvoices, invoiceCodeTokens, invoicePaidAmount, kindOf } from './contractBilling.js';
import { computeContractTax } from '../../../shared/invoiceTax.js';
import { sortCodes } from '../../../shared/boothGroups.js';

// Gabungkan Invoice (AGENTS.md §49): booths shown as ONE merged booth (auto-merge group, §18) that were billed with
// separate invoices get one invoice. The oldest invoice is kept (its number stays), the others are canceled with
// `merged_into_id` and their payments move to the kept invoice. Amounts are the SUM of the invoices as issued
// (discounts, PPN, money received); a booth of the group without invoice joins at its booth price - private discount.
// Booth rows are never changed.

const EPSILON = 1;
const statusOf = (inv) => String(inv?.payment_status || 'UNPAID').toUpperCase();
const n = (v) => Number(v) || 0;
const key = (c) => String(c || '').trim().toLowerCase();
const parseItems = (inv) => { try { return JSON.parse(inv.items_json || '[]') || []; } catch (e) { return []; } };
const taxMethodOf = (inv) => inv.tax_method || (n(inv.tax_rate) > 0 ? 'exclusive' : 'none');

function boothRow(floorplanId, code) {
  return db.prepare('SELECT * FROM booths WHERE floorplan_id = ? AND deleted_at IS NULL AND LOWER(TRIM(code)) = LOWER(TRIM(?))').get(floorplanId, code);
}

/** Plan for one merge group: the invoices, the booths without invoice, the result, or why it cannot be merged. */
export function planGroupMerge(floorplanId, codes) {
  const byId = new Map();
  codes.forEach(code => getContractInvoices(floorplanId, code, '')
    .filter(inv => statusOf(inv) !== 'CANCELED')
    .forEach(inv => byId.set(inv.id, inv)));
  const invoices = [...byId.values()].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)));
  const covered = new Set(invoices.flatMap(inv => invoiceCodeTokens(inv.booth_code).map(key)));
  const unbilled = codes.filter(c => !covered.has(key(c)));
  const needsMerge = invoices.length > 1 || (invoices.length === 1 && unbilled.length > 0);
  if (!invoices.length || !needsMerge) return null;

  const keeper = invoices[0];
  let blocked = null;
  if (invoices.some(inv => kindOf(inv) !== 'full')) {
    blocked = 'Salah satu booth memakai Invoice DP / Pelunasan. Gabungkan manual: batalkan dulu invoice yang belum dibayar.';
  } else if (new Set(invoices.map(inv => `${taxMethodOf(inv)}|${taxMethodOf(inv) === 'none' ? 0 : n(inv.tax_rate)}`)).size > 1) {
    blocked = 'PPN invoice-invoice ini berbeda (dengan / tanpa PPN atau tarifnya). Samakan PPN-nya dulu lewat Edit Invoice.';
  } else if (invoices.some(inv => key(inv.company_name) !== key(keeper.company_name))) {
    blocked = 'Nama perusahaan di invoice-invoice ini berbeda. Samakan dulu lewat Edit Invoice.';
  }

  const method = taxMethodOf(keeper);
  const rate = method === 'none' ? 0 : n(keeper.tax_rate);
  const extra = unbilled.map(code => {
    const b = boothRow(floorplanId, code);
    const t = computeContractTax({ subtotal: b?.price, discount: b?.discount_amount, rate, method });
    return { code, booth: b, ...t };
  });
  if (!blocked && extra.some(e => !e.booth)) blocked = 'Data booth tidak ditemukan.';

  const sum = (fn) => invoices.reduce((acc, inv) => acc + fn(inv), 0) + 0;
  const subtotal = sum(inv => n(inv.subtotal)) + extra.reduce((a, e) => a + n(e.subtotal), 0);
  const discount = sum(inv => n(inv.discount_amount)) + extra.reduce((a, e) => a + n(e.discount), 0);
  const ppn = sum(inv => n(inv.tax_amount)) + extra.reduce((a, e) => a + n(e.ppn), 0);
  const total = sum(inv => n(inv.total_amount)) + extra.reduce((a, e) => a + n(e.total), 0);
  const dpp = sum(inv => (inv.dpp_amount === null || inv.dpp_amount === undefined) ? n(inv.total_amount) - n(inv.tax_amount) : n(inv.dpp_amount))
    + extra.reduce((a, e) => a + n(e.dpp), 0);
  const paid = sum(inv => invoicePaidAmount(inv));
  const status = paid >= total - EPSILON ? 'PAID'
    : paid > 0 ? 'PARTIAL'
      : invoices.some(inv => statusOf(inv) === 'PENDING') ? 'PENDING' : 'UNPAID';
  const boothCode = sortCodes([...new Set([...invoices.flatMap(inv => invoiceCodeTokens(inv.booth_code)), ...unbilled])]).join('+');

  return {
    floorplanId, codes, boothCode, companyName: keeper.company_name, blocked,
    invoices: invoices.map(inv => ({
      id: inv.id, number: inv.invoice_number, boothCode: inv.booth_code, status: statusOf(inv),
      total: n(inv.total_amount), paid: invoicePaidAmount(inv), discount: n(inv.discount_amount)
    })),
    unbilled: extra.map(e => ({ code: e.code, total: n(e.total), discount: n(e.discount) })),
    result: {
      keeperId: keeper.id, number: keeper.invoice_number, subtotal, discount, ppn, dpp, total, paid,
      remaining: Math.max(0, total - paid), status, method, rate
    },
    _rows: { invoices, extra, keeper }
  };
}

const publicPlan = (p) => { const { _rows, ...rest } = p; return rest; };

/** Every merge group of the given floorplans (all live ones when empty) that still has split invoices. */
export function mergeCandidates(floorplanIds = []) {
  const ids = floorplanIds.length
    ? floorplanIds
    : db.prepare('SELECT id FROM floorplans WHERE deleted_at IS NULL').all().map(r => r.id);
  const titles = new Map(db.prepare('SELECT id, title FROM floorplans').all().map(r => [r.id, r.title]));
  const out = [];
  ids.forEach(fpId => {
    const { groups } = computeFloorplanMergeGroups(fpId);
    groups.forEach(g => {
      const plan = planGroupMerge(fpId, g.codes);
      if (plan) out.push({ ...publicPlan(plan), projectTitle: titles.get(fpId) || '', label: g.joinedCode });
    });
  });
  return out;
}

/** Merges the invoices of the group that contains `codes` (all codes must be in one active merge group). */
export function mergeGroupInvoices(floorplanId, codes, actorName = 'Admin') {
  const { byCode } = computeFloorplanMergeGroups(floorplanId);
  const group = byCode.get(key(codes[0]));
  if (!group || codes.some(c => byCode.get(key(c)) !== group)) {
    const err = new Error('Booth-booth ini tidak (lagi) tampil sebagai satu booth gabungan.');
    err.status = 409; err.code = 'NOT_MERGED';
    throw err;
  }
  const run = db.transaction(() => {
    const plan = planGroupMerge(floorplanId, group.codes);
    if (!plan) { const e = new Error('Invoice booth ini sudah satu.'); e.status = 409; e.code = 'NOTHING_TO_MERGE'; throw e; }
    if (plan.blocked) { const e = new Error(plan.blocked); e.status = 409; e.code = 'MERGE_BLOCKED'; throw e; }
    const { invoices, extra, keeper } = plan._rows;
    const absorbed = invoices.slice(1);
    const r = plan.result;
    const when = new Date().toLocaleDateString('id-ID', { timeZone: 'Asia/Jakarta' });

    const items = [
      ...invoices.flatMap(parseItems),
      ...contractItems(extra.map(e => e.booth))
    ].map((it, i) => ({ ...it, id: `item-${i + 1}` }));
    const reasons = [...new Set(invoices.map(inv => String(inv.discount_reason || '').trim())
      .concat(extra.map(e => String(e.booth?.discount_reason || '').trim())).filter(Boolean))];
    const display = keeper.tax_display === 'hide' && r.method === 'inclusive' ? 'hide' : 'show';
    const note = ` [Gabungan ${plan.boothCode}: ${[...absorbed.map(i => i.invoice_number), ...extra.map(e => `booth ${e.code}`)].join(', ')} digabung ke invoice ini pada ${when} oleh ${actorName}]`;

    db.prepare(`
      UPDATE invoices SET booth_code = @boothCode, booth_id = NULL, items_json = @items,
        subtotal = @subtotal, discount_type = 'nominal', discount_value = @discount, discount_amount = @discount, discount_reason = @reason,
        tax_rate = @rate, tax_amount = @ppn, dpp_amount = @dpp, tax_method = @method, tax_display = @display,
        total_amount = @total, paid_amount = @paid, remaining_amount = @remaining, payment_status = @status,
        contract_total = @total, contract_tax_rate = @rate, contract_subtotal = @subtotal, contract_discount = @discount,
        contract_dpp = @dpp, contract_tax_method = @method, contract_tax_display = @display,
        notes = COALESCE(notes, '') || @note, updated_at = CURRENT_TIMESTAMP
      WHERE id = @id
    `).run({
      id: keeper.id, boothCode: plan.boothCode, items: JSON.stringify(items),
      subtotal: r.subtotal, discount: r.discount, reason: reasons.join('; '),
      rate: r.rate, ppn: r.ppn, dpp: r.dpp, method: r.method, display,
      total: r.total, paid: r.status === 'PAID' ? r.total : r.paid, remaining: r.status === 'PAID' ? 0 : r.remaining, status: r.status,
      note
    });

    const cancel = db.prepare(`
      UPDATE invoices SET payment_status = 'CANCELED', remaining_amount = 0, merged_into_id = ?,
        paid_amount = ?, notes = COALESCE(notes, '') || ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `);
    absorbed.forEach(inv => cancel.run(keeper.id, invoicePaidAmount(inv),
      ` [Digabung ke ${keeper.invoice_number} pada ${when} oleh ${actorName}; pembayaran Rp ${invoicePaidAmount(inv).toLocaleString('id-ID')} dipindahkan ke invoice itu]`, inv.id));

    // Bookings point to the kept invoice (their own invoice was merged, or they had none yet)
    const numbers = absorbed.map(i => i.invoice_number);
    const updOrder = db.prepare(`UPDATE orders SET invoice_number = ? WHERE floorplan_id = ? AND deleted_at IS NULL
      AND (invoice_number = ? OR (COALESCE(invoice_number, '') = '' AND LOWER(TRIM(booth_code)) = LOWER(TRIM(?))))`);
    numbers.forEach(num => updOrder.run(keeper.invoice_number, floorplanId, num, '\u0000'));
    extra.forEach(e => updOrder.run(keeper.invoice_number, floorplanId, '\u0000', e.code));
    return { plan: publicPlan(plan), absorbed: numbers };
  });
  return run();
}
