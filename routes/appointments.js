/**
 * Appointment / Scheduling routes
 *
 * GET    /appointments                  – list (with date range filter)
 * POST   /appointments                  – create appointment
 * GET    /appointments/:id              – detail
 * PUT    /appointments/:id              – update
 * PATCH  /appointments/:id/status       – confirm | complete | cancel | no_show
 * DELETE /appointments/:id              – cancel
 *
 * POST   /appointments/book (public)    – online booking from customer portal
 */
const router = require('express').Router();
const { db, log } = require('../db');
const { requireAuth } = require('../middleware/auth');

// ─── Public online booking (no auth) ─────────────────────────────────────────
router.post('/book', (req, res) => {
  // In production you'd validate a shop_slug or public token
  const { shop_id, customer_name, customer_email, customer_phone, vehicle_desc, service_notes, scheduled_at } = req.body;
  if (!shop_id || !customer_email || !scheduled_at) {
    return res.status(400).json({ error: 'shop_id, customer_email, and scheduled_at are required' });
  }

  const shop = db.prepare('SELECT id FROM shops WHERE id = ?').get(shop_id);
  if (!shop) return res.status(404).json({ error: 'Shop not found' });

  // Upsert customer by email
  let customer = db.prepare('SELECT * FROM customers WHERE email = ? AND shop_id = ?').get(customer_email, shop_id);
  if (!customer) {
    const [first_name = '', last_name = ''] = (customer_name || '').split(' ');
    const r = db.prepare(
      'INSERT INTO customers (shop_id, first_name, last_name, email, phone) VALUES (?,?,?,?,?)'
    ).run(shop_id, first_name, last_name || '—', customer_email, customer_phone || null);
    customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(r.lastInsertRowid);
  }

  const result = db.prepare(`
    INSERT INTO appointments
      (shop_id, customer_id, title, notes, scheduled_at, status, booked_online)
    VALUES (?, ?, ?, ?, ?, 'scheduled', 1)
  `).run(
    shop_id,
    customer.id,
    service_notes ? `Online booking: ${service_notes}` : 'Online booking',
    vehicle_desc || null,
    scheduled_at,
  );

  res.status(201).json({
    message: 'Appointment requested. We will confirm shortly.',
    appointment_id: result.lastInsertRowid,
  });
});

// ─── All routes below require auth ────────────────────────────────────────────
router.use(requireAuth);

// ─── List ─────────────────────────────────────────────────────────────────────
router.get('/', (req, res) => {
  const { date_from, date_to, technician_id, status, limit = 100, offset = 0 } = req.query;

  let query = `
    SELECT a.*,
           c.first_name || ' ' || c.last_name AS customer_name,
           c.phone AS customer_phone,
           v.year, v.make, v.model,
           t.name AS technician_name, t.color AS technician_color
    FROM appointments a
    LEFT JOIN customers  c  ON c.id = a.customer_id
    LEFT JOIN vehicles   v  ON v.id = a.vehicle_id
    LEFT JOIN technicians t ON t.id = a.technician_id
    WHERE a.shop_id = ?
  `;
  const args = [req.shop_id];

  if (date_from)     { query += ' AND date(a.scheduled_at) >= ?'; args.push(date_from); }
  if (date_to)       { query += ' AND date(a.scheduled_at) <= ?'; args.push(date_to); }
  if (technician_id) { query += ' AND a.technician_id = ?';       args.push(technician_id); }
  if (status)        { query += ' AND a.status = ?';              args.push(status); }

  query += ' ORDER BY a.scheduled_at ASC LIMIT ? OFFSET ?';
  args.push(Number(limit), Number(offset));

  res.json(db.prepare(query).all(...args));
});

// ─── Create ───────────────────────────────────────────────────────────────────
router.post('/', (req, res) => {
  const {
    customer_id, vehicle_id, technician_id, work_order_id,
    title, notes, scheduled_at, duration_minutes = 60,
  } = req.body;

  if (!title || !scheduled_at) {
    return res.status(400).json({ error: 'title and scheduled_at are required' });
  }

  const result = db.prepare(`
    INSERT INTO appointments
      (shop_id, customer_id, vehicle_id, technician_id, work_order_id,
       title, notes, scheduled_at, duration_minutes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    req.shop_id,
    customer_id    || null,
    vehicle_id     || null,
    technician_id  || null,
    work_order_id  || null,
    title, notes || null, scheduled_at,
    duration_minutes,
  );

  const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(result.lastInsertRowid);
  log(req.shop_id, req.user.user_id, 'created_appointment', 'appointment', appt.id, { title }, req.ip);
  res.status(201).json(appt);
});

// ─── Detail ───────────────────────────────────────────────────────────────────
router.get('/:id', (req, res) => {
  const appt = db.prepare(`
    SELECT a.*,
           c.first_name || ' ' || c.last_name AS customer_name,
           c.email AS customer_email, c.phone AS customer_phone,
           v.year, v.make, v.model,
           t.name AS technician_name
    FROM appointments a
    LEFT JOIN customers  c  ON c.id = a.customer_id
    LEFT JOIN vehicles   v  ON v.id = a.vehicle_id
    LEFT JOIN technicians t ON t.id = a.technician_id
    WHERE a.id = ? AND a.shop_id = ?
  `).get(req.params.id, req.shop_id);

  if (!appt) return res.status(404).json({ error: 'Appointment not found' });
  res.json(appt);
});

// ─── Update ───────────────────────────────────────────────────────────────────
router.put('/:id', (req, res) => {
  const appt = db.prepare('SELECT * FROM appointments WHERE id = ? AND shop_id = ?').get(req.params.id, req.shop_id);
  if (!appt) return res.status(404).json({ error: 'Appointment not found' });

  const { customer_id, vehicle_id, technician_id, title, notes, scheduled_at, duration_minutes } = req.body;
  db.prepare(`
    UPDATE appointments
    SET customer_id=?, vehicle_id=?, technician_id=?, title=?, notes=?, scheduled_at=?, duration_minutes=?
    WHERE id=?
  `).run(
    customer_id     ?? appt.customer_id,
    vehicle_id      ?? appt.vehicle_id,
    technician_id   ?? appt.technician_id,
    title           ?? appt.title,
    notes           ?? appt.notes,
    scheduled_at    ?? appt.scheduled_at,
    duration_minutes ?? appt.duration_minutes,
    appt.id,
  );

  res.json(db.prepare('SELECT * FROM appointments WHERE id = ?').get(appt.id));
});

// ─── Status ───────────────────────────────────────────────────────────────────
router.patch('/:id/status', (req, res) => {
  const appt = db.prepare('SELECT * FROM appointments WHERE id = ? AND shop_id = ?').get(req.params.id, req.shop_id);
  if (!appt) return res.status(404).json({ error: 'Appointment not found' });

  const VALID = ['scheduled', 'confirmed', 'completed', 'cancelled', 'no_show'];
  const { status } = req.body;
  if (!VALID.includes(status)) return res.status(400).json({ error: `status must be: ${VALID.join(', ')}` });

  db.prepare('UPDATE appointments SET status=? WHERE id=?').run(status, appt.id);
  log(req.shop_id, req.user.user_id, 'appt_status_changed', 'appointment', appt.id,
    { from: appt.status, to: status }, req.ip);

  res.json(db.prepare('SELECT * FROM appointments WHERE id = ?').get(appt.id));
});

router.delete('/:id', (req, res) => {
  const appt = db.prepare('SELECT * FROM appointments WHERE id = ? AND shop_id = ?').get(req.params.id, req.shop_id);
  if (!appt) return res.status(404).json({ error: 'Appointment not found' });
  db.prepare("UPDATE appointments SET status='cancelled' WHERE id=?").run(appt.id);
  res.json({ message: 'Appointment cancelled' });
});

module.exports = router;
