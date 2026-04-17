/**
 * Technician routes
 *
 * GET    /technicians            – list all active techs
 * POST   /technicians            – add technician
 * GET    /technicians/:id        – detail + current status + stats
 * PUT    /technicians/:id        – update
 * DELETE /technicians/:id        – deactivate
 *
 * GET    /technicians/:id/schedule   – work orders assigned to tech
 * GET    /technicians/:id/time       – time entries + total hours logged
 */
const router = require('express').Router();
const { db, log } = require('../db');
const { requireAuth } = require('../middleware/auth');

router.use(requireAuth);

router.get('/', (req, res) => {
  const { active = 'true' } = req.query;
  const techs = db.prepare(`
    SELECT t.*,
           COUNT(DISTINCT wo.id) AS open_jobs
    FROM technicians t
    LEFT JOIN work_orders wo ON wo.technician_id = t.id
                             AND wo.status IN ('scheduled','in_progress','awaiting_parts','awaiting_approval')
                             AND wo.shop_id = t.shop_id
    WHERE t.shop_id = ? AND t.active = ?
    GROUP BY t.id
    ORDER BY t.name
  `).all(req.shop_id, active === 'false' ? 0 : 1);

  res.json(techs);
});

router.post('/', (req, res) => {
  const { name, email, phone, hourly_rate, color } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });

  const result = db.prepare(`
    INSERT INTO technicians (shop_id, name, email, phone, hourly_rate, color)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(req.shop_id, name, email || null, phone || null, hourly_rate || 0, color || '#3B82F6');

  const tech = db.prepare('SELECT * FROM technicians WHERE id = ?').get(result.lastInsertRowid);
  log(req.shop_id, req.user.user_id, 'added_technician', 'technician', tech.id, { name }, req.ip);
  res.status(201).json(tech);
});

router.get('/:id', (req, res) => {
  const tech = db.prepare(
    'SELECT * FROM technicians WHERE id = ? AND shop_id = ?'
  ).get(req.params.id, req.shop_id);
  if (!tech) return res.status(404).json({ error: 'Technician not found' });

  const openJobs = db.prepare(`
    SELECT COUNT(*) AS n FROM work_orders
    WHERE technician_id = ? AND status IN ('scheduled','in_progress','awaiting_parts','awaiting_approval')
  `).get(tech.id).n;

  const hoursThisMonth = db.prepare(`
    SELECT COALESCE(SUM(
      (julianday(COALESCE(clocked_out_at, datetime('now'))) - julianday(clocked_in_at)) * 24
    ), 0) AS hours
    FROM time_entries
    WHERE technician_id = ? AND strftime('%Y-%m', clocked_in_at) = strftime('%Y-%m', 'now')
  `).get(tech.id).hours;

  const revenueThisMonth = db.prepare(`
    SELECT COALESCE(SUM(i.total), 0) AS revenue
    FROM invoices i
    JOIN work_orders wo ON wo.id = i.work_order_id
    WHERE wo.technician_id = ? AND i.status = 'paid'
      AND strftime('%Y-%m', i.paid_at) = strftime('%Y-%m', 'now')
  `).get(tech.id).revenue;

  res.json({
    ...tech,
    stats: {
      open_jobs:         openJobs,
      hours_this_month:  +hoursThisMonth.toFixed(1),
      revenue_this_month: +revenueThisMonth.toFixed(2),
    },
  });
});

router.put('/:id', (req, res) => {
  const tech = db.prepare(
    'SELECT * FROM technicians WHERE id = ? AND shop_id = ?'
  ).get(req.params.id, req.shop_id);
  if (!tech) return res.status(404).json({ error: 'Technician not found' });

  const { name, email, phone, hourly_rate, color, active } = req.body;
  db.prepare(`
    UPDATE technicians SET name=?, email=?, phone=?, hourly_rate=?, color=?, active=?
    WHERE id=?
  `).run(
    name        ?? tech.name,
    email       ?? tech.email,
    phone       ?? tech.phone,
    hourly_rate ?? tech.hourly_rate,
    color       ?? tech.color,
    active      !== undefined ? (active ? 1 : 0) : tech.active,
    tech.id,
  );

  res.json(db.prepare('SELECT * FROM technicians WHERE id = ?').get(tech.id));
});

router.delete('/:id', (req, res) => {
  const tech = db.prepare(
    'SELECT * FROM technicians WHERE id = ? AND shop_id = ?'
  ).get(req.params.id, req.shop_id);
  if (!tech) return res.status(404).json({ error: 'Technician not found' });

  db.prepare('UPDATE technicians SET active=0 WHERE id=?').run(tech.id);
  res.json({ message: 'Technician deactivated' });
});

router.get('/:id/schedule', (req, res) => {
  const tech = db.prepare('SELECT id FROM technicians WHERE id = ? AND shop_id = ?').get(req.params.id, req.shop_id);
  if (!tech) return res.status(404).json({ error: 'Technician not found' });

  const { date_from, date_to } = req.query;
  let query = `
    SELECT wo.*,
           c.first_name || ' ' || c.last_name AS customer_name,
           v.year, v.make, v.model
    FROM work_orders wo
    LEFT JOIN customers c ON c.id = wo.customer_id
    LEFT JOIN vehicles  v ON v.id = wo.vehicle_id
    WHERE wo.technician_id = ? AND wo.shop_id = ?
      AND wo.status NOT IN ('completed','cancelled')
  `;
  const args = [tech.id, req.shop_id];

  if (date_from) { query += ' AND date(wo.scheduled_at) >= ?'; args.push(date_from); }
  if (date_to)   { query += ' AND date(wo.scheduled_at) <= ?'; args.push(date_to); }

  query += ' ORDER BY wo.scheduled_at';
  res.json(db.prepare(query).all(...args));
});

router.get('/:id/time', (req, res) => {
  const tech = db.prepare('SELECT id FROM technicians WHERE id = ? AND shop_id = ?').get(req.params.id, req.shop_id);
  if (!tech) return res.status(404).json({ error: 'Technician not found' });

  const { month } = req.query; // e.g. "2026-04"
  let query = `
    SELECT te.*,
           wo.title AS work_order_title,
           ROUND((julianday(COALESCE(te.clocked_out_at, datetime('now')))
                  - julianday(te.clocked_in_at)) * 24, 2) AS hours
    FROM time_entries te
    JOIN work_orders wo ON wo.id = te.work_order_id
    WHERE te.technician_id = ?
  `;
  const args = [tech.id];

  if (month) { query += " AND strftime('%Y-%m', te.clocked_in_at) = ?"; args.push(month); }
  query += ' ORDER BY te.clocked_in_at DESC';

  const entries = db.prepare(query).all(...args);
  const totalHours = entries.reduce((s, e) => s + (e.hours || 0), 0);

  res.json({ entries, total_hours: +totalHours.toFixed(2) });
});

module.exports = router;
