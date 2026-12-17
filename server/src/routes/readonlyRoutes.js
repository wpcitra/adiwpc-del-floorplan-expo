import express from 'express';
import crypto from 'crypto';
import db from '../db.js';
import { readBackupStatus } from '../utils/backup.js';
import { writeAuditLog } from '../middleware/audit.js';
import { clientIp } from '../middleware/auth.js';

// Read-only data window for the MCP server (AGENTS.md §51). GET only, one long token (READONLY_API_TOKEN, env only),
// every answer masks personal data (phone, PIC, email) and never contains passwords, sessions, tokens or request bodies.
const router = express.Router();

const tokenOk = (given) => {
  const secret = String(process.env.READONLY_API_TOKEN || '');
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(secret);
  return secret.length >= 24 && a.length === b.length && crypto.timingSafeEqual(a, b);
};

// Masking: "081234567890" -> "****7890", "Budi Santoso" -> "B*** S***"
export const maskPhone = (v) => { const d = String(v || '').replace(/\D/g, ''); return d ? `****${d.slice(-4)}` : ''; };
export const maskName = (v) => String(v || '').trim().split(/\s+/).filter(Boolean).map(w => `${w[0]}***`).join(' ');

const hits = new Map(); // ip -> timestamps, max 120 calls per minute
router.use((req, res, next) => {
  if (req.method !== 'GET') return res.sendStatus(405);
  if (!process.env.READONLY_API_TOKEN) return res.sendStatus(404);
  const ip = clientIp(req);
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < 60000);
  list.push(now);
  hits.set(ip, list);
  if (list.length > 120) return res.status(429).json({ success: false, error: 'Terlalu banyak permintaan' });
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!tokenOk(bearer)) return res.sendStatus(401);
  // reading production data leaves a trace (the path only, never the answer)
  writeAuditLog({ user: null, action: 'Baca data (MCP)', category: 'Baca Data', target: req.path, summary: JSON.stringify(req.query).slice(0, 200), method: 'GET', path: `/api/readonly${req.path}`, statusCode: 200, ip });
  next();
});

const limitOf = (req, def = 100) => Math.min(500, Math.max(1, Number(req.query.limit) || def));
const like = (q) => `%${String(q).replace(/[\\%_]/g, '\\$&')}%`;
const FACILITY = "(i.invoice_kind = 'facility' OR i.id LIKE 'inv_fac_%')";
const flag = (v) => v === '1' || v === 'true';

router.get('/health', (req, res) => {
  res.json({ success: true, backup: readBackupStatus().lastSuccess?.at || null, now: new Date().toISOString() });
});

router.get('/projects', (req, res) => {
  res.json({ success: true, projects: db.prepare(`
    SELECT id, title, status, public_slug AS slug, deleted_at AS deletedAt, updated_at AS updatedAt
    FROM floorplans ORDER BY updated_at DESC LIMIT 200`).all() });
});

// Booth money and counts per project (booth invoices and facility invoices kept apart, like the Dashboard)
router.get('/summary', (req, res) => {
  const fp = req.query.project ? String(req.query.project) : null;
  const scope = fp ? 'AND floorplan_id = @fp' : '';
  const booths = db.prepare(`SELECT LOWER(status) AS status, COUNT(*) AS count FROM booths WHERE deleted_at IS NULL ${scope} GROUP BY 1`).all({ fp });
  const money = (facility) => db.prepare(`
    SELECT COUNT(*) AS invoices, COALESCE(SUM(total_amount), 0) AS billed, COALESCE(SUM(paid_amount), 0) AS paid,
           COALESCE(SUM(tax_amount), 0) AS tax
    FROM invoices i WHERE deleted_at IS NULL AND UPPER(payment_status) != 'CANCELED' ${fp ? 'AND floorplan_id = @fp' : ''}
      AND ${facility ? '' : 'NOT '}${FACILITY}`).get({ fp });
  const requests = db.prepare(`
    SELECT status, COUNT(*) AS count, COALESCE(SUM(total_amount), 0) AS total FROM facility_requests
    WHERE deleted_at IS NULL ${fp ? 'AND project_id = @fp' : ''} GROUP BY status`).all({ fp });
  res.json({ success: true, project: fp, booths, boothInvoices: money(false), facilityInvoices: money(true), facilityRequestsByStatus: requests });
});

router.get('/invoices', (req, res) => {
  const where = [];
  const p = { limit: limitOf(req) };
  if (!flag(req.query.includeDeleted)) where.push('i.deleted_at IS NULL');
  if (req.query.project) { where.push('i.floorplan_id = @fp'); p.fp = String(req.query.project); }
  if (req.query.kind === 'facility') where.push(FACILITY);
  else if (req.query.kind) { where.push("COALESCE(i.invoice_kind, 'full') = @kind AND NOT " + FACILITY); p.kind = String(req.query.kind); }
  if (req.query.status) { where.push('UPPER(i.payment_status) = @status'); p.status = String(req.query.status).toUpperCase(); }
  if (req.query.q) { where.push("(i.invoice_number LIKE @q ESCAPE '\\' OR i.booth_code LIKE @q ESCAPE '\\' OR i.company_name LIKE @q ESCAPE '\\')"); p.q = like(req.query.q); }
  const rows = db.prepare(`
    SELECT i.invoice_number AS number, COALESCE(i.invoice_kind, 'full') AS kind, i.floorplan_id AS project, i.booth_code AS booth,
           i.company_name AS company, i.payment_status AS status, i.subtotal, i.discount_amount AS discount, i.tax_amount AS tax,
           i.total_amount AS total, i.paid_amount AS paid, i.remaining_amount AS remaining, i.contract_total AS contractTotal,
           i.created_at AS createdAt, i.deleted_at AS deletedAt, i.merged_into_id AS mergedInto
    FROM invoices i ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY i.created_at DESC LIMIT @limit`).all(p);
  res.json({ success: true, count: rows.length, invoices: rows });
});

router.get('/facility-requests', (req, res) => {
  const where = [];
  const p = { limit: limitOf(req) };
  if (!flag(req.query.includeDeleted)) where.push('r.deleted_at IS NULL');
  if (req.query.status) { where.push('r.status = @status'); p.status = String(req.query.status).toUpperCase(); }
  if (req.query.q) { where.push("(r.booth_code LIKE @q ESCAPE '\\' OR r.company_name LIKE @q ESCAPE '\\')"); p.q = like(req.query.q); }
  const rows = db.prepare(`
    SELECT r.id, r.project_id AS project, r.booth_code AS booth, r.company_name AS company, r.status, r.total_amount AS requestTotal,
           r.created_at AS createdAt, r.deleted_at AS deletedAt,
           i.invoice_number AS invoiceNumber, i.payment_status AS invoiceStatus, i.total_amount AS invoiceTotal,
           i.paid_amount AS invoicePaid, i.tax_amount AS invoiceTax, i.deleted_at AS invoiceDeletedAt
    FROM facility_requests r LEFT JOIN invoices i ON i.id = r.invoice_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY r.created_at DESC LIMIT @limit`).all(p);
  res.json({ success: true, count: rows.length, requests: rows });
});

router.get('/booths', (req, res) => {
  const where = ['deleted_at IS NULL'];
  const p = { limit: limitOf(req, 200) };
  if (req.query.project) { where.push('floorplan_id = @fp'); p.fp = String(req.query.project); }
  if (req.query.status) { where.push('LOWER(status) = @status'); p.status = String(req.query.status).toLowerCase(); }
  if (req.query.q) { where.push("(code LIKE @q ESCAPE '\\' OR owner_name LIKE @q ESCAPE '\\')"); p.q = like(req.query.q); }
  const rows = db.prepare(`
    SELECT floorplan_id AS project, code, status, owner_name AS tenant, category, price, discount_amount AS discount,
           width_m AS widthM, height_m AS heightM, price_mode AS priceMode
    FROM booths WHERE ${where.join(' AND ')} ORDER BY code LIMIT @limit`).all(p);
  res.json({ success: true, count: rows.length, booths: rows });
});

// Bookings with personal data masked
router.get('/tenants', (req, res) => {
  const where = ['o.deleted_at IS NULL'];
  const p = { limit: limitOf(req) };
  if (req.query.project) { where.push('o.floorplan_id = @fp'); p.fp = String(req.query.project); }
  if (req.query.q) { where.push("(o.company_name LIKE @q ESCAPE '\\' OR o.booth_code LIKE @q ESCAPE '\\')"); p.q = like(req.query.q); }
  const rows = db.prepare(`
    SELECT o.id, o.floorplan_id AS project, o.booth_code AS booth, o.company_name AS company, o.pic_name AS pic, o.phone,
           o.payment_status AS status, o.payment_type AS plan, o.dp_percent AS dpPercent, o.total_amount AS total,
           o.invoice_number AS invoiceNumber, o.source, o.created_at AS createdAt
    FROM orders o WHERE ${where.join(' AND ')} ORDER BY o.created_at DESC LIMIT @limit`).all(p)
    .map(r => ({ ...r, pic: maskName(r.pic), phone: maskPhone(r.phone) }));
  res.json({ success: true, count: rows.length, tenants: rows });
});

// Activity log without IP addresses and request details
router.get('/audit', (req, res) => {
  const where = [];
  const p = { limit: limitOf(req, 50) };
  if (req.query.category) { where.push('category = @category'); p.category = String(req.query.category); }
  if (req.query.q) { where.push("(action LIKE @q ESCAPE '\\' OR target LIKE @q ESCAPE '\\' OR summary LIKE @q ESCAPE '\\')"); p.q = like(req.query.q); }
  const rows = db.prepare(`
    SELECT created_at AS at, user_name AS user, user_role AS role, category, action, target, summary
    FROM audit_logs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT @limit`).all(p)
    .map(r => ({ ...r, user: r.user === 'Publik (tanpa login)' ? r.user : maskName(r.user) }));
  res.json({ success: true, count: rows.length, entries: rows });
});

export default router;
