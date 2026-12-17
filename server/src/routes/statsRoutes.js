import express from 'express';
import db from '../db.js';
import { applyBoothStatusToContract } from '../utils/boothStatus.js';
import { getContractInvoices } from '../utils/contractBilling.js';
import { syncPaymentStatusFromInvoices } from '../utils/syncPaymentStatus.js';
import { getExhibitorsData } from './orderRoutes.js';
import { lockedUnitExtras } from '../utils/boothMergeGroups.js';
import { invoiceTaxView, paidTaxOf } from '../../../shared/invoiceTax.js';

// PPN is collected for the state, not revenue: split the invoices' billed / received money into DPP and PPN
function invoiceTaxTotals(rows) {
  const byId = new Map(rows.map(r => [r.id, r]));
  let billed = 0;
  let collected = 0;
  rows.forEach(inv => {
    const status = String(inv.payment_status || 'UNPAID').toUpperCase();
    if (status === 'CANCELED') return;
    let items = [];
    try { items = JSON.parse(inv.items_json || '[]'); } catch (e) {}
    const view = invoiceTaxView({ ...inv, items, related_invoice: byId.get(inv.related_invoice_id) || null });
    billed += view.ppn;
    const paid = status === 'PAID' ? Number(inv.total_amount) || 0 : status === 'PARTIAL' ? Number(inv.paid_amount) || 0 : 0;
    collected += paidTaxOf(view, paid);
  });
  return { billed, collected };
}

const router = express.Router();

// GET /api/stats - Dashboard metrics and charts data with project/floorplan filter
router.get('/', (req, res) => {
  try {
    // Ensure all booth and order statuses strictly follow the Invoice & Tenant Management page
    syncPaymentStatusFromInvoices();

    const rawProjectId = req.query.projectId || req.query.floorplanId;
    const floorplanId = rawProjectId && rawProjectId !== 'all' ? rawProjectId : null;

    // Fetch all project floorplans to populate the Project Selector list
    const floorplans = db.prepare(`
      SELECT fp.id, fp.event_id, fp.title, fp.status, fp.blueprint_json, fp.created_at, fp.updated_at,
             COALESCE(e.title, 'Event Expo') as event_title,
             COALESCE(e.venue, 'Jakarta Convention Center') as event_venue,
             COALESCE(e.start_date, fp.created_at) as start_date
      FROM floorplans fp
      LEFT JOIN events e ON fp.event_id = e.id
      WHERE fp.deleted_at IS NULL
      ORDER BY fp.created_at ASC, fp.updated_at DESC
    `).all();

    const floorplanList = floorplans.map(fp => {
      const booths = db.prepare(`SELECT * FROM booths WHERE floorplan_id = ? AND deleted_at IS NULL`).all(fp.id);
      // a booth locked into one unit ("Kunci jadi 1 unit") counts once
      const lockExtra = lockedUnitExtras(fp.id);
      const totalBooths = booths.length - lockExtra.total;
      const availableBooths = booths.filter(b => b.status === 'available').length - lockExtra.available;
      const reservedBooths = booths.filter(b => b.status === 'reserved').length - lockExtra.reserved;
      const soldBooths = booths.filter(b => b.status === 'sold').length - lockExtra.sold;
      const freeBooths = booths.filter(b => b.category === 'Free' || b.price === 0).length;
      const totalRevenue = booths.filter(b => b.status === 'sold' && b.category !== 'Free' && b.price > 0)
        .reduce((acc, b) => acc + (b.price || 0), 0);
      const potentialRevenue = booths.filter(b => b.category !== 'Free' && b.price > 0)
        .reduce((acc, b) => acc + (b.price || 0), 0);

      return {
        id: fp.id,
        event_id: fp.event_id,
        event_title: fp.event_title,
        title: fp.title || 'Denah Tanpa Judul',
        venue: fp.event_venue,
        status: fp.status || 'draft',
        is_published: fp.status === 'published',
        start_date: fp.start_date || fp.created_at,
        totalBooths,
        availableBooths,
        reservedBooths,
        soldBooths,
        freeBooths,
        totalRevenue,
        potentialRevenue,
        paidPercentage: totalBooths > 0 ? Number(((soldBooths / totalBooths) * 100).toFixed(1)) : 0,
        bookedPercentage: totalBooths > 0 ? Number(((reservedBooths / totalBooths) * 100).toFixed(1)) : 0,
        freePercentage: totalBooths > 0 ? Number(((freeBooths / totalBooths) * 100).toFixed(1)) : 0,
        availablePercentage: totalBooths > 0 ? Number(((availableBooths / totalBooths) * 100).toFixed(1)) : 0,
        created_at: fp.created_at,
        updated_at: fp.updated_at
      };
    });

    const eventsList = db.prepare(`SELECT * FROM events ORDER BY created_at ASC`).all().map(evt => {
      const halls = floorplanList.filter(f => f.event_id === evt.id);
      return {
        id: evt.id,
        title: evt.title,
        venue: evt.venue,
        halls
      };
    });

    // Determine target project filter: can be an event ID (aggregates all halls) or a specific hall/floorplan ID
    let targetFloorplanIds = [];
    let selectedProjectInfo = null;

    if (rawProjectId && rawProjectId !== 'all' && rawProjectId !== 'global') {
      const matchingHalls = db.prepare('SELECT id FROM floorplans WHERE event_id = ? AND deleted_at IS NULL').all(rawProjectId);
      if (matchingHalls.length > 0) {
        targetFloorplanIds = matchingHalls.map(h => h.id);
        const evt = db.prepare('SELECT * FROM events WHERE id = ?').get(rawProjectId);
        selectedProjectInfo = {
          id: rawProjectId,
          title: evt ? `${evt.title} (Semua Hall)` : 'Event Pameran',
          venue: evt?.venue || 'Venue'
        };
      } else {
        targetFloorplanIds = [rawProjectId];
        selectedProjectInfo = floorplanList.find(p => p.id === rawProjectId) || null;
      }
    }

    const hasFilter = targetFloorplanIds.length > 0;
    const inPlaceholders = hasFilter ? targetFloorplanIds.map(() => '?').join(',') : '';
    const boothFilterClause = hasFilter 
      ? `WHERE floorplan_id IN (${inPlaceholders}) AND deleted_at IS NULL` 
      : `WHERE deleted_at IS NULL`;
    const boothParams = hasFilter ? targetFloorplanIds : [];

    // a booth locked into one unit ("Kunci jadi 1 unit") counts once
    const lockExtra = (hasFilter ? targetFloorplanIds : floorplans.map(fp => fp.id)).reduce((acc, id) => {
      const e = lockedUnitExtras(id);
      Object.keys(acc).forEach(k => { acc[k] += e[k] || 0; });
      return acc;
    }, { total: 0, available: 0, reserved: 0, sold: 0 });
    const totalBooths = db.prepare(`SELECT COUNT(*) as count FROM booths ${boothFilterClause}`).get(...boothParams).count - lockExtra.total;
    
    const available = db.prepare(`
      SELECT COUNT(*) as count FROM booths 
      ${hasFilter ? `WHERE floorplan_id IN (${inPlaceholders}) AND status = 'available' AND deleted_at IS NULL` : "WHERE status = 'available' AND deleted_at IS NULL"}
    `).get(...boothParams).count - lockExtra.available;

    const reserved = db.prepare(`
      SELECT COUNT(*) as count FROM booths 
      ${hasFilter ? `WHERE floorplan_id IN (${inPlaceholders}) AND status = 'reserved' AND deleted_at IS NULL` : "WHERE status = 'reserved' AND deleted_at IS NULL"}
    `).get(...boothParams).count - lockExtra.reserved;

    const sold = db.prepare(`
      SELECT COUNT(*) as count FROM booths 
      ${hasFilter ? `WHERE floorplan_id IN (${inPlaceholders}) AND status = 'sold' AND deleted_at IS NULL` : "WHERE status = 'sold' AND deleted_at IS NULL"}
    `).get(...boothParams).count - lockExtra.sold;
    
    // Free / Additional booths (category is 'Free' or price is 0)
    const freeCount = db.prepare(`
      SELECT COUNT(*) as count FROM booths 
      ${hasFilter ? `WHERE floorplan_id IN (${inPlaceholders}) AND (category = 'Free' OR price = 0) AND deleted_at IS NULL` : "WHERE (category = 'Free' OR price = 0) AND deleted_at IS NULL"}
    `).get(...boothParams).count;

    // Financial revenue: the invoices table is the single source of truth. Booth sales and facility add-ons are
    // two separate turnovers: a facility invoice (invoice_kind 'facility' / id inv_fac_*, §44) never counts as booth money
    const allInvoiceRows = hasFilter
      ? db.prepare(`SELECT * FROM invoices WHERE (floorplan_id IN (${inPlaceholders}) OR event_id = ?) AND deleted_at IS NULL`).all(...targetFloorplanIds, rawProjectId)
      : db.prepare('SELECT * FROM invoices WHERE deleted_at IS NULL').all();
    const isFacilityInvoice = (inv) => inv.invoice_kind === 'facility' || String(inv.id || '').startsWith('inv_fac_');
    const invoiceRows = allInvoiceRows.filter(inv => !isFacilityInvoice(inv));
    const facilityRows = allInvoiceRows.filter(isFacilityInvoice);
    const statusOf = (inv) => String(inv.payment_status || 'UNPAID').toUpperCase();
    const receivedOf = (inv) => statusOf(inv) === 'PAID' ? Number(inv.total_amount) || 0 : statusOf(inv) === 'PARTIAL' ? Number(inv.paid_amount) || 0 : 0;
    const openOf = (inv) => ['UNPAID', 'PENDING'].includes(statusOf(inv)) ? Number(inv.total_amount) || 0
      : statusOf(inv) === 'PARTIAL' ? Math.max(0, (Number(inv.total_amount) || 0) - (Number(inv.paid_amount) || 0)) : 0;
    const sumOf = (rows, fn) => rows.reduce((acc, inv) => acc + fn(inv), 0);

    const paidInvoiceRevenue = sumOf(invoiceRows, receivedOf);
    const unpaidInvoiceAmount = sumOf(invoiceRows, openOf);
    const taxTotals = invoiceTaxTotals(invoiceRows);

    const liveFacility = facilityRows.filter(inv => statusOf(inv) !== 'CANCELED');
    const facility = {
      billed: sumOf(liveFacility, inv => Number(inv.total_amount) || 0),
      received: sumOf(liveFacility, receivedOf),
      remaining: sumOf(liveFacility, openOf),
      invoices: liveFacility.length,
      paidInvoices: liveFacility.filter(inv => statusOf(inv) === 'PAID').length
    };

    // Uang masuk dipecah (AGENTS.md §40): invoices paid in full vs down payments (a paid DP invoice is still a DP)
    const received = { fullAmount: 0, fullCount: 0, dpAmount: 0, dpCount: 0 };
    invoiceRows.forEach(inv => {
      const st = String(inv.payment_status || '').toUpperCase();
      if (st === 'PAID' && inv.invoice_kind !== 'dp') { received.fullAmount += Number(inv.total_amount) || 0; received.fullCount += 1; }
      else if (st === 'PAID') { received.dpAmount += Number(inv.total_amount) || 0; received.dpCount += 1; }
      else if (st === 'PARTIAL') { received.dpAmount += Number(inv.paid_amount) || 0; received.dpCount += 1; }
    });

    // Booked booths without any live contract invoice: their value is not billed yet, so it is in no invoice total
    const unbilledBooths = db.prepare(`
      SELECT id, floorplan_id, code, status, owner_name, price, discount_amount FROM booths
      WHERE ${hasFilter ? `floorplan_id IN (${inPlaceholders}) AND ` : ''} status IN ('reserved', 'sold') AND deleted_at IS NULL
    `).all(...boothParams)
      .filter(b => !getContractInvoices(b.floorplan_id, b.code, b.id).some(inv => String(inv.payment_status || '').toUpperCase() !== 'CANCELED'))
      .map(b => ({ floorplanId: b.floorplan_id, code: b.code, status: b.status, ownerName: b.owner_name || '', value: Math.max(0, (Number(b.price) || 0) - (Number(b.discount_amount) || 0)) }))
      .sort((a, b) => a.code.localeCompare(b.code, 'id', { numeric: true }));
    const availableValue = db.prepare(`
      SELECT SUM(price) as total FROM booths
      WHERE ${hasFilter ? `floorplan_id IN (${inPlaceholders}) AND ` : ''} status = 'available' AND (category != 'Free' OR category IS NULL) AND price > 0 AND deleted_at IS NULL
    `).get(...boothParams)?.total || 0;

    let orderRevenue = 0;
    if (hasFilter) {
      const row = db.prepare(`SELECT SUM(total_amount) as total FROM orders WHERE floorplan_id IN (${inPlaceholders}) AND payment_status = 'PAID' AND deleted_at IS NULL`).get(...targetFloorplanIds);
      orderRevenue = row?.total || 0;
    } else {
      const row = db.prepare("SELECT SUM(total_amount) as total FROM orders WHERE payment_status = 'PAID' AND deleted_at IS NULL").get();
      orderRevenue = row?.total || 0;
    }

    const soldBoothsRevenue = db.prepare(`
      SELECT SUM(price) as total FROM booths 
      WHERE ${hasFilter ? `floorplan_id IN (${inPlaceholders}) AND ` : ''} status = 'sold' AND (category != 'Free' OR category IS NULL) AND price > 0 AND deleted_at IS NULL
    `).get(...boothParams)?.total || 0;
    
    const reservedBoothsRevenue = db.prepare(`
      SELECT SUM(price) as total FROM booths 
      WHERE ${hasFilter ? `floorplan_id IN (${inPlaceholders}) AND ` : ''} status = 'reserved' AND (category != 'Free' OR category IS NULL) AND price > 0 AND deleted_at IS NULL
    `).get(...boothParams)?.total || 0;

    const remainingBill = unpaidInvoiceAmount > 0 ? unpaidInvoiceAmount : reservedBoothsRevenue;

    // Potential revenue excludes Free / 0 price booths
    const potentialRevenueRow = db.prepare(`
      SELECT SUM(price) as total FROM booths 
      WHERE ${hasFilter ? `floorplan_id IN (${inPlaceholders}) AND ` : ''} (category != 'Free' OR category IS NULL) AND price > 0 AND deleted_at IS NULL
    `).get(...boothParams);
    const potentialRevenue = potentialRevenueRow?.total || 0;
    const totalRevenue = paidInvoiceRevenue > 0 ? paidInvoiceRevenue : Math.max(orderRevenue, soldBoothsRevenue);

    // Percentage calculations
    const paidPercentage = totalBooths > 0 ? Number(((sold / totalBooths) * 100).toFixed(1)) : 0;
    const bookedPercentage = totalBooths > 0 ? Number(((reserved / totalBooths) * 100).toFixed(1)) : 0;
    const availablePercentage = totalBooths > 0 ? Number(((available / totalBooths) * 100).toFixed(1)) : 0;
    const freePercentage = totalBooths > 0 ? Number(((freeCount / totalBooths) * 100).toFixed(1)) : 0;
    const remainingPercentage = potentialRevenue > 0 ? Number(((remainingBill / potentialRevenue) * 100).toFixed(1)) : 0;

    // Synchronized Exhibitor Brand List (strictly matches Exhibitor Directory / order authority)
    const exhibitorsList = getExhibitorsData(rawProjectId && rawProjectId !== 'all' ? rawProjectId : null);

    // Category Breakdown (computed directly from booths table)
    const categoryRows = db.prepare(`
      SELECT category, status, COUNT(*) as count 
      FROM booths 
      ${boothFilterClause}
      GROUP BY category, status
    `).all(...boothParams);

    const categoryMap = {};
    categoryRows.forEach(r => {
      const cat = r.category || 'Standard';
      if (!categoryMap[cat]) categoryMap[cat] = { name: cat, total: 0, sold: 0, reserved: 0, free: 0, available: 0 };
      const c = Number(r.count) || 0;
      categoryMap[cat].total += c;
      if (r.status === 'sold') categoryMap[cat].sold += c;
      else if (r.status === 'reserved') categoryMap[cat].reserved += c;
      else if (r.status === 'available') categoryMap[cat].available += c;
    });
    const categoryBreakdown = Object.values(categoryMap).map(c => {
      const filled = c.sold + c.reserved;
      return {
        ...c,
        filled,
        occupancy: c.total > 0 ? Number(((filled / c.total) * 100).toFixed(1)) : 0,
        isSoldOut: c.available === 0 && c.total > 0
      };
    }).sort((a, b) => b.total - a.total);

    res.json({
      success: true,
      selectedProjectId: rawProjectId || 'all',
      selectedProject: selectedProjectInfo,
      eventsList,
      floorplanList,
      exhibitorsList,
      categoryBreakdown,
      stats: {
        totalBooths,
        available,
        reserved,
        sold,
        paidCount: sold,
        bookedCount: reserved,
        availableCount: available,
        freeCount,
        paidPercentage,
        bookedPercentage,
        availablePercentage,
        freePercentage,
        occupancyRate: totalBooths > 0 ? Number((((sold + reserved) / totalBooths) * 100).toFixed(1)) : 0,
        totalRevenue,
        // Received money split: before PPN (revenue) and the PPN inside it; totalTaxBilled = PPN on all active invoices
        revenueExclTax: paidInvoiceRevenue > 0 ? Math.max(0, totalRevenue - taxTotals.collected) : totalRevenue,
        taxCollected: paidInvoiceRevenue > 0 ? taxTotals.collected : 0,
        totalTaxBilled: taxTotals.billed,
        potentialRevenue,
        remainingBill,
        remainingPercentage,
        paidInFullAmount: received.fullAmount,
        paidInFullInvoices: received.fullCount,
        downPaymentAmount: received.dpAmount,
        downPaymentInvoices: received.dpCount,
        unbilledBooths,
        unbilledCount: unbilledBooths.length,
        unbilledValue: unbilledBooths.reduce((sum, b) => sum + b.value, 0),
        availableValue,
        // Facility add-ons: their own turnover, never inside the booth figures above
        facilityBilled: facility.billed,
        facilityRevenue: facility.received,
        facilityRemaining: facility.remaining,
        facilityInvoices: facility.invoices,
        facilityPaidInvoices: facility.paidInvoices
      }
    });
  } catch (error) {
    console.error("Dashboard stats error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// PATCH /api/stats/booth/:id/status - Update booth status and brand name directly from Dashboard
router.patch('/booth/:id/status', (req, res) => {
  try {
    const { id } = req.params;
    const { status, owner_name } = req.body;
    
    let booth = db.prepare('SELECT * FROM booths WHERE id = ?').get(id);
    if (!booth) {
      booth = db.prepare(`
        SELECT b.* FROM booths b
        JOIN orders o ON (o.booth_id = b.id OR (o.floorplan_id = b.floorplan_id AND (o.booth_code = b.code OR ('+' || b.code || '+') LIKE ('%+' || o.booth_code || '+%'))))
        WHERE o.id = ? AND b.deleted_at IS NULL LIMIT 1
      `).get(id);
    }
    if (!booth) {
      booth = db.prepare('SELECT * FROM booths WHERE LOWER(TRIM(code)) = LOWER(TRIM(?)) AND deleted_at IS NULL LIMIT 1').get(id);
    }
    if (!booth) {
      // Check if it's an order record without an active booth row
      const ord = db.prepare('SELECT * FROM orders WHERE id = ? AND deleted_at IS NULL').get(id);
      if (ord) {
        if (owner_name !== undefined) {
          db.prepare('UPDATE orders SET company_name = ? WHERE id = ?').run(owner_name, ord.id);
          db.prepare('UPDATE invoices SET company_name = ?, updated_at = CURRENT_TIMESTAMP WHERE invoice_number = ? OR (floorplan_id = ? AND booth_code = ?)').run(owner_name, ord.invoice_number, ord.floorplan_id, ord.booth_code);
        }
        return res.json({
          success: true,
          message: `Data brand order ${ord.id} berhasil diperbarui!`,
          boothId: id,
          newStatus: status
        });
      }
      return res.status(404).json({ success: false, error: 'Booth tidak ditemukan' });
    }

    const updates = [];
    const params = [];
    if (status !== undefined) {
      updates.push('status = ?');
      params.push(status);
    }
    if (owner_name !== undefined) {
      updates.push('owner_name = ?');
      params.push(owner_name);
    }
    updates.push('updated_at = CURRENT_TIMESTAMP');
    params.push(booth.id);

    db.prepare(`UPDATE booths SET ${updates.join(', ')} WHERE id = ?`).run(...params);

    // Sync the booth CONTRACT invoices (DP + Pelunasan / Penuh) and orders of this floorplan; add-on invoices are not touched
    const statusWarnings = (status !== undefined || owner_name !== undefined) ? applyBoothStatusToContract(booth, status, owner_name) : [];

    // Also sync canvas JSON if floorplan exists
    if (booth.floorplan_id) {
      const fpRecord = db.prepare('SELECT canvas_fabric_json FROM floorplans WHERE id = ?').get(booth.floorplan_id);
      if (fpRecord && fpRecord.canvas_fabric_json) {
        try {
          const fabricData = JSON.parse(fpRecord.canvas_fabric_json);
          if (fabricData.objects) {
            fabricData.objects.forEach(obj => {
              if ((obj.isBooth || obj.boothData) && (obj.boothData?.code === booth.code || obj.boothData?.id === id)) {
                if (obj.boothData) {
                  if (status !== undefined) obj.boothData.status = status;
                  if (owner_name !== undefined) obj.boothData.ownerName = owner_name;
                }
              }
            });
            db.prepare('UPDATE floorplans SET canvas_fabric_json = ? WHERE id = ?').run(
              JSON.stringify(fabricData),
              booth.floorplan_id
            );
          }
        } catch (e) {
          console.error("Error updating canvas JSON in status patch:", e);
        }
      }
    }

    res.json({
      success: true,
      message: `Status booth ${booth.code} berhasil diperbarui ke '${status}'!`,
      boothId: id,
      newStatus: status,
      warnings: statusWarnings
    });
  } catch (error) {
    console.error("Update booth status error:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
