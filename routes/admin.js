/**
 * Admin routes (owner-only)
 *
 * GET  /admin/shop          – shop profile
 * PUT  /admin/shop          – update shop settings
 * GET  /admin/users         – list all staff
 * GET  /admin/activity      – audit log
 * GET  /admin/leads         – alias to leads (convenience)
 * GET  /admin/stats         – aggregate stats for admin overview
 */
const router = require('express').Router();
const { db, log } = require('../db');
const { requireRole } = require('../middleware/auth');

router.use(...requireRole('owner', 'manager'));

// ─── Shop profile ─────────────────────────────────────────────────────────────
router.get('/shop', (req, res) => {
  const shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(req.shop_id);
  if (!shop) return res.status(404).json({ error: 'Shop not found' });
  res.json(shop);
});

router.put('/shop', (req, res) => {
  const shop = db.prepare('SELECT * FROM shops WHERE id = ?').get(req.shop_id);
  if (!shop) return res.status(404).json({ error: 'Shop not found' });

  const { name, phone, address, city, state, zip, logo_url, tax_rate } = req.body;
  db.prepare(`
    UPDATE shops SET name=?, phone=?, address=?, city=?, state=?, zip=?, logo_url=?, tax_rate=?
    WHERE id=?
  `).run(
    name     ?? shop.name,
    phone    ?? shop.phone,
    address  ?? shop.address,
    city     ?? shop.city,
    state    ?? shop.state,
    zip      ?? shop.zip,
    logo_url ?? shop.logo_url,
    tax_rate ?? shop.tax_rate,
    shop.id,
  );

  log(req.shop_id, req.user.user_id, 'updated_shop_settings', 'shop', shop.id, null, req.ip);
  res.json(db.prepare('SELECT * FROM shops WHERE id = ?').get(shop.id));
});

// ─── Staff ────────────────────────────────────────────────────────────────────
router.get('/users', (req, res) => {
  const users = db.prepare(`
    SELECT id, email, name, role, last_login_at, created_at
    FROM users WHERE shop_id = ?
    ORDER BY role, name
  `).all(req.shop_id);
  res.json(users);
});

// ─── Activity log ─────────────────────────────────────────────────────────────
router.get('/activity', (req, res) => {
  const { action, resource_type, user_id, limit = 100, offset = 0 } = req.query;

  let query  = `
    SELECT al.*, u.name AS user_name, u.email AS user_email
    FROM activity_log al
    LEFT JOIN users u ON u.id = al.user_id
    WHERE al.shop_id = ?
  `;
  const args = [req.shop_id];

  if (action)        { query += ' AND al.action = ?';        args.push(action); }
  if (resource_type) { query += ' AND al.resource_type = ?'; args.push(resource_type); }
  if (user_id)       { query += ' AND al.user_id = ?';       args.push(user_id); }

  query += ' ORDER BY al.created_at DESC LIMIT ? OFFSET ?';
  args.push(Number(limit), Number(offset));

  const events = db.prepare(query).all(...args);
  const total  = db.prepare('SELECT COUNT(*) AS n FROM activity_log WHERE shop_id = ?').get(req.shop_id).n;

  res.json({ events, total });
});

// ─── All-in-one admin stats ───────────────────────────────────────────────────
router.get('/stats', (req, res) => {
  const s = req.shop_id;

  const leadsTotal      = db.prepare('SELECT COUNT(*) AS n FROM leads').get().n;
  const leadsConverted  = db.prepare("SELECT COUNT(*) AS n FROM leads WHERE converted_at IS NOT NULL").get().n;
  const leadsToday      = db.prepare("SELECT COUNT(*) AS n FROM leads WHERE date(created_at)=date('now')").get().n;

  const totalCustomers  = db.prepare('SELECT COUNT(*) AS n FROM customers WHERE shop_id=?').get(s).n;
  const totalVehicles   = db.prepare('SELECT COUNT(*) AS n FROM vehicles  WHERE shop_id=?').get(s).n;
  const openOrders      = db.prepare("SELECT COUNT(*) AS n FROM work_orders WHERE shop_id=? AND status NOT IN ('completed','cancelled')").get(s).n;
  const completedOrders = db.prepare("SELECT COUNT(*) AS n FROM work_orders WHERE shop_id=? AND status='completed'").get(s).n;

  const paidRevenue = db.prepare("SELECT COALESCE(SUM(total),0) AS r FROM invoices WHERE shop_id=? AND status='paid'").get(s).r;
  const outstanding = db.prepare("SELECT COALESCE(SUM(total-amount_paid),0) AS r FROM invoices WHERE shop_id=? AND status NOT IN ('paid','void')").get(s).r;

  const lowStock = db.prepare('SELECT COUNT(*) AS n FROM parts WHERE shop_id=? AND quantity<=reorder_point AND reorder_point>0').get(s).n;
  const activeTechs = db.prepare('SELECT COUNT(*) AS n FROM technicians WHERE shop_id=? AND active=1').get(s).n;

  res.json({
    leads: {
      total: leadsTotal,
      converted: leadsConverted,
      today: leadsToday,
      conversion_rate: leadsTotal > 0 ? +((leadsConverted / leadsTotal) * 100).toFixed(1) : 0,
    },
    shop: {
      total_customers:   totalCustomers,
      total_vehicles:    totalVehicles,
      active_technicians: activeTechs,
      open_work_orders:  openOrders,
      completed_orders:  completedOrders,
    },
    financials: {
      total_paid_revenue: +paidRevenue.toFixed(2),
      outstanding:        +outstanding.toFixed(2),
    },
    inventory: {
      low_stock_parts: lowStock,
    },
  });
});

module.exports = router;
