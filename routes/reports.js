/**
 * Reports & Analytics routes
 *
 * GET /reports/dashboard          – overview KPIs (MTD revenue, avg ticket, jobs done)
 * GET /reports/revenue            – revenue by period (daily/weekly/monthly)
 * GET /reports/revenue-by-service – revenue broken down by service type
 * GET /reports/technicians        – technician performance (revenue, hours, jobs)
 * GET /reports/parts-margin       – parts cost vs price margin
 * GET /reports/aro                – average repair order value + car count trends
 * GET /reports/customers          – new vs returning customer stats
 */
const router = require('express').Router();
const { db } = require('../db');
const { requireAuth } = require('../middleware/auth');

router.use(requireAuth);

// ─── Dashboard Overview ────────────────────────────────────────────────────────
router.get('/dashboard', (req, res) => {
  const shopId = req.shop_id;

  const mtd = db.prepare(`
    SELECT
      COALESCE(SUM(total), 0)  AS revenue,
      COUNT(*) AS invoice_count
    FROM invoices
    WHERE shop_id = ? AND status = 'paid'
      AND strftime('%Y-%m', paid_at) = strftime('%Y-%m', 'now')
  `).get(shopId);

  const prevMonth = db.prepare(`
    SELECT COALESCE(SUM(total), 0) AS revenue
    FROM invoices
    WHERE shop_id = ? AND status = 'paid'
      AND strftime('%Y-%m', paid_at) = strftime('%Y-%m', date('now','-1 month'))
  `).get(shopId).revenue;

  const avgTicket = mtd.invoice_count > 0
    ? +(mtd.revenue / mtd.invoice_count).toFixed(2)
    : 0;

  const revenueGrowth = prevMonth > 0
    ? +(((mtd.revenue - prevMonth) / prevMonth) * 100).toFixed(1)
    : null;

  const openWorkOrders = db.prepare(`
    SELECT status, COUNT(*) AS n FROM work_orders
    WHERE shop_id = ? AND status NOT IN ('completed','cancelled')
    GROUP BY status
  `).all(shopId);

  const jobsDoneThisMonth = db.prepare(`
    SELECT COUNT(*) AS n FROM work_orders
    WHERE shop_id = ? AND status = 'completed'
      AND strftime('%Y-%m', completed_at) = strftime('%Y-%m', 'now')
  `).get(shopId).n;

  const overdueInvoices = db.prepare(`
    SELECT COUNT(*) AS n, COALESCE(SUM(total - amount_paid), 0) AS outstanding
    FROM invoices
    WHERE shop_id = ? AND status NOT IN ('paid','void')
      AND due_date < date('now')
  `).get(shopId);

  const newCustomersThisMonth = db.prepare(`
    SELECT COUNT(*) AS n FROM customers
    WHERE shop_id = ? AND strftime('%Y-%m', created_at) = strftime('%Y-%m', 'now')
  `).get(shopId).n;

  res.json({
    mtd_revenue:          +mtd.revenue.toFixed(2),
    prev_month_revenue:   +prevMonth.toFixed(2),
    revenue_growth_pct:   revenueGrowth,
    avg_ticket:           avgTicket,
    jobs_done_this_month: jobsDoneThisMonth,
    open_work_orders:     openWorkOrders,
    overdue_invoices:     overdueInvoices,
    new_customers_mtd:    newCustomersThisMonth,
  });
});

// ─── Revenue by period ────────────────────────────────────────────────────────
router.get('/revenue', (req, res) => {
  const { period = 'monthly', months = 6 } = req.query;
  const shopId = req.shop_id;

  let groupBy, format, label;
  if (period === 'daily') {
    format  = "%Y-%m-%d";
    label   = 'date';
    groupBy = `strftime('${format}', paid_at)`;
  } else if (period === 'weekly') {
    format  = "%Y-W%W";
    label   = 'week';
    groupBy = `strftime('${format}', paid_at)`;
  } else {
    format  = "%Y-%m";
    label   = 'month';
    groupBy = `strftime('${format}', paid_at)`;
  }

  const rows = db.prepare(`
    SELECT ${groupBy} AS period,
           COALESCE(SUM(total), 0)   AS revenue,
           COUNT(*)                   AS invoice_count,
           COALESCE(AVG(total), 0)   AS avg_ticket
    FROM invoices
    WHERE shop_id = ? AND status = 'paid'
      AND paid_at >= date('now', ? )
    GROUP BY ${groupBy}
    ORDER BY period
  `).all(shopId, `-${months} months`);

  res.json(rows.map(r => ({
    ...r,
    revenue:    +r.revenue.toFixed(2),
    avg_ticket: +r.avg_ticket.toFixed(2),
  })));
});

// ─── Revenue by service/item type ─────────────────────────────────────────────
router.get('/revenue-by-service', (req, res) => {
  const { months = 3 } = req.query;

  const rows = db.prepare(`
    SELECT ii.description,
           SUM(ii.total) AS revenue,
           COUNT(*)       AS count
    FROM invoice_items ii
    JOIN invoices i ON i.id = ii.invoice_id
    WHERE i.shop_id = ? AND i.status = 'paid'
      AND i.paid_at >= date('now', ?)
    GROUP BY ii.description
    ORDER BY revenue DESC
    LIMIT 20
  `).all(req.shop_id, `-${months} months`);

  res.json(rows.map(r => ({ ...r, revenue: +r.revenue.toFixed(2) })));
});

// ─── Technician performance ────────────────────────────────────────────────────
router.get('/technicians', (req, res) => {
  const { months = 1 } = req.query;

  const rows = db.prepare(`
    SELECT t.id, t.name,
           COUNT(DISTINCT wo.id)  AS jobs_completed,
           COALESCE(SUM(i.total), 0) AS revenue_generated,
           COALESCE(SUM(
             (julianday(COALESCE(te.clocked_out_at, datetime('now')))
              - julianday(te.clocked_in_at)) * 24
           ), 0) AS hours_worked
    FROM technicians t
    LEFT JOIN work_orders wo ON wo.technician_id = t.id
                              AND wo.status = 'completed'
                              AND wo.completed_at >= date('now', ?)
    LEFT JOIN invoices i ON i.work_order_id = wo.id AND i.status = 'paid'
    LEFT JOIN time_entries te ON te.technician_id = t.id
                               AND te.clocked_in_at >= date('now', ?)
    WHERE t.shop_id = ? AND t.active = 1
    GROUP BY t.id
    ORDER BY revenue_generated DESC
  `).all(`-${months} months`, `-${months} months`, req.shop_id);

  res.json(rows.map(r => ({
    ...r,
    revenue_generated: +r.revenue_generated.toFixed(2),
    hours_worked:      +r.hours_worked.toFixed(1),
    revenue_per_hour:  r.hours_worked > 0 ? +(r.revenue_generated / r.hours_worked).toFixed(2) : 0,
  })));
});

// ─── Parts margin ─────────────────────────────────────────────────────────────
router.get('/parts-margin', (req, res) => {
  const { months = 3 } = req.query;

  const rows = db.prepare(`
    SELECT woi.description,
           SUM(woi.quantity) AS units_sold,
           SUM(woi.quantity * woi.cost)       AS total_cost,
           SUM(woi.quantity * woi.unit_price) AS total_revenue,
           ROUND(
             (1 - (SUM(woi.quantity * woi.cost) / NULLIF(SUM(woi.quantity * woi.unit_price), 0))) * 100
           , 1) AS margin_pct
    FROM work_order_items woi
    JOIN work_orders wo ON wo.id = woi.work_order_id
    WHERE wo.shop_id = ? AND woi.type = 'part'
      AND wo.completed_at >= date('now', ?)
    GROUP BY woi.description
    ORDER BY total_revenue DESC
    LIMIT 20
  `).all(req.shop_id, `-${months} months`);

  res.json(rows.map(r => ({
    ...r,
    total_cost:    +(r.total_cost || 0).toFixed(2),
    total_revenue: +(r.total_revenue || 0).toFixed(2),
  })));
});

// ─── ARO & car count ──────────────────────────────────────────────────────────
router.get('/aro', (req, res) => {
  const { months = 6 } = req.query;

  const rows = db.prepare(`
    SELECT strftime('%Y-%m', i.paid_at) AS month,
           COUNT(DISTINCT wo.vehicle_id) AS car_count,
           COALESCE(SUM(i.total), 0)    AS revenue,
           COALESCE(AVG(i.total), 0)    AS aro
    FROM invoices i
    JOIN work_orders wo ON wo.id = i.work_order_id
    WHERE i.shop_id = ? AND i.status = 'paid'
      AND i.paid_at >= date('now', ?)
    GROUP BY month
    ORDER BY month
  `).all(req.shop_id, `-${months} months`);

  res.json(rows.map(r => ({
    ...r,
    revenue: +r.revenue.toFixed(2),
    aro:     +r.aro.toFixed(2),
  })));
});

// ─── Customer stats ───────────────────────────────────────────────────────────
router.get('/customers', (req, res) => {
  const { months = 3 } = req.query;

  const total       = db.prepare('SELECT COUNT(*) AS n FROM customers WHERE shop_id = ?').get(req.shop_id).n;
  const newThisMonth = db.prepare(`
    SELECT COUNT(*) AS n FROM customers
    WHERE shop_id = ? AND created_at >= date('now', ?)
  `).get(req.shop_id, `-${months} months`).n;

  // Returning = visited more than once in last N months
  const returning = db.prepare(`
    SELECT COUNT(*) AS n FROM (
      SELECT customer_id FROM work_orders
      WHERE shop_id = ? AND created_at >= date('now', ?)
      GROUP BY customer_id HAVING COUNT(*) > 1
    )
  `).get(req.shop_id, `-${months} months`).n;

  res.json({
    total_customers:  total,
    new_customers:    newThisMonth,
    returning:        returning,
    first_time:       Math.max(0, newThisMonth - returning),
  });
});

module.exports = router;
