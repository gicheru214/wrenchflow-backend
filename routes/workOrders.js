/**
 * Work Order routes (the core operational workflow)
 *
 * GET    /work-orders                     – list (filter by status/tech/date)
 * POST   /work-orders                     – create
 * GET    /work-orders/:id                 – detail + line items + time entries
 * PUT    /work-orders/:id                 – update
 * PATCH  /work-orders/:id/status          – change status (start, complete, etc.)
 * DELETE /work-orders/:id                 – delete
 *
 * GET    /work-orders/:id/items           – list line items
 * POST   /work-orders/:id/items           – add line item
 * PUT    /work-orders/:id/items/:iid      – update line item
 * DELETE /work-orders/:id/items/:iid      – remove line item
 *
 * POST   /work-orders/:id/clock-in        – technician clocks in
 * POST   /work-orders/:id/clock-out       – technician clocks out
 * GET    /work-orders/:id/time-entries     – list time entries
 */
const router = require('express').Router();
const { db, log } = require('../db');
const { requireAuth } = require('../middleware/auth');

router.use(requireAuth);

// ─── Helpers ──────────────────────────────────────────────────────────────────

const VALID_STATUSES = ['scheduled', 'in_progress', 'awaiting_parts', 'awaiting_approval', 'completed', 'cancelled'];

function totalLineItems(workOrderId) {
  const row = db.prepare(`
    SELECT COALESCE(SUM(quantity * unit_price), 0) AS total
    FROM work_order_items WHERE work_order_id = ?
  `).get(workOrderId);
  return row.total;
}

function getWorkOrder(id, shopId) {
  return db.prepare('SELECT * FROM work_orders WHERE id = ? AND shop_id = ?').get(id, shopId);
}

// ─── List ─────────────────────────────────────────────────────────────────────

router.get('/', (req, res) => {
  const { status, technician_id, customer_id, date_from, date_to, search, limit = 50, offset = 0 } = req.query;

  let query = `
    SELECT wo.*,
           c.first_name || ' ' || c.last_name AS customer_name,
           c.phone AS customer_phone,
           v.year, v.make, v.model, v.license_plate,
           t.name AS technician_name,
           COALESCE(SUM(woi.quantity * woi.unit_price), 0) AS subtotal
    FROM work_orders wo
    LEFT JOIN customers  c   ON c.id = wo.customer_id
    LEFT JOIN vehicles   v   ON v.id = wo.vehicle_id
    LEFT JOIN technicians t  ON t.id = wo.technician_id
    LEFT JOIN work_order_items woi ON woi.work_order_id = wo.id
    WHERE wo.shop_id = ?
  `;
  const args = [req.shop_id];

  if (status)        { query += ' AND wo.status = ?';         args.push(status); }
  if (technician_id) { query += ' AND wo.technician_id = ?';  args.push(technician_id); }
  if (customer_id)   { query += ' AND wo.customer_id = ?';    args.push(customer_id); }
  if (date_from)     { query += ' AND date(wo.scheduled_at) >= ?'; args.push(date_from); }
  if (date_to)       { query += ' AND date(wo.scheduled_at) <= ?'; args.push(date_to); }
  if (search) {
    query += ` AND (wo.title LIKE ? OR c.first_name LIKE ? OR c.last_name LIKE ? OR v.license_plate LIKE ?)`;
    const s = `%${search}%`;
    args.push(s, s, s, s);
  }

  query += ' GROUP BY wo.id ORDER BY wo.scheduled_at DESC LIMIT ? OFFSET ?';
  args.push(Number(limit), Number(offset));

  const workOrders = db.prepare(query).all(...args);
  const total      = db.prepare('SELECT COUNT(*) AS n FROM work_orders WHERE shop_id = ?').get(req.shop_id).n;

  res.json({ work_orders: workOrders, total });
});

// ─── Create ───────────────────────────────────────────────────────────────────

router.post('/', (req, res) => {
  const {
    customer_id, vehicle_id, technician_id,
    title, description, customer_concern, internal_notes,
    status, mileage_in, scheduled_at,
  } = req.body;

  if (!title) return res.status(400).json({ error: 'title is required' });

  const result = db.prepare(`
    INSERT INTO work_orders
      (shop_id, customer_id, vehicle_id, technician_id, status, title,
       description, customer_concern, internal_notes, mileage_in, scheduled_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    req.shop_id,
    customer_id    || null,
    vehicle_id     || null,
    technician_id  || null,
    status         || 'scheduled',
    title,
    description    || null,
    customer_concern || null,
    internal_notes || null,
    mileage_in     || null,
    scheduled_at   || null,
  );

  const wo = db.prepare('SELECT * FROM work_orders WHERE id = ?').get(result.lastInsertRowid);
  log(req.shop_id, req.user.user_id, 'created_work_order', 'work_order', wo.id, { title }, req.ip);
  res.status(201).json(wo);
});

// ─── Detail ───────────────────────────────────────────────────────────────────

router.get('/:id', (req, res) => {
  const wo = db.prepare(`
    SELECT wo.*,
           c.first_name || ' ' || c.last_name AS customer_name,
           c.phone AS customer_phone, c.email AS customer_email,
           v.year, v.make, v.model, v.vin, v.license_plate, v.mileage AS vehicle_mileage,
           t.name AS technician_name, t.hourly_rate AS technician_rate
    FROM work_orders wo
    LEFT JOIN customers  c  ON c.id = wo.customer_id
    LEFT JOIN vehicles   v  ON v.id = wo.vehicle_id
    LEFT JOIN technicians t ON t.id = wo.technician_id
    WHERE wo.id = ? AND wo.shop_id = ?
  `).get(req.params.id, req.shop_id);

  if (!wo) return res.status(404).json({ error: 'Work order not found' });

  const items       = db.prepare('SELECT * FROM work_order_items WHERE work_order_id = ?').all(wo.id);
  const timeEntries = db.prepare(`
    SELECT te.*, t.name AS technician_name
    FROM time_entries te
    LEFT JOIN technicians t ON t.id = te.technician_id
    WHERE te.work_order_id = ?
    ORDER BY te.clocked_in_at
  `).all(wo.id);

  const subtotal = items.reduce((sum, i) => sum + i.quantity * i.unit_price, 0);

  res.json({ ...wo, items, time_entries: timeEntries, subtotal });
});

// ─── Update ───────────────────────────────────────────────────────────────────

router.put('/:id', (req, res) => {
  const wo = getWorkOrder(req.params.id, req.shop_id);
  if (!wo) return res.status(404).json({ error: 'Work order not found' });

  const {
    customer_id, vehicle_id, technician_id,
    title, description, customer_concern, internal_notes,
    mileage_in, mileage_out, scheduled_at,
  } = req.body;

  db.prepare(`
    UPDATE work_orders SET
      customer_id=?, vehicle_id=?, technician_id=?,
      title=?, description=?, customer_concern=?, internal_notes=?,
      mileage_in=?, mileage_out=?, scheduled_at=?
    WHERE id=?
  `).run(
    customer_id      ?? wo.customer_id,
    vehicle_id       ?? wo.vehicle_id,
    technician_id    ?? wo.technician_id,
    title            ?? wo.title,
    description      ?? wo.description,
    customer_concern ?? wo.customer_concern,
    internal_notes   ?? wo.internal_notes,
    mileage_in       ?? wo.mileage_in,
    mileage_out      ?? wo.mileage_out,
    scheduled_at     ?? wo.scheduled_at,
    wo.id,
  );

  log(req.shop_id, req.user.user_id, 'updated_work_order', 'work_order', wo.id, null, req.ip);
  res.json(db.prepare('SELECT * FROM work_orders WHERE id = ?').get(wo.id));
});

// ─── Status change ────────────────────────────────────────────────────────────

router.patch('/:id/status', (req, res) => {
  const wo = getWorkOrder(req.params.id, req.shop_id);
  if (!wo) return res.status(404).json({ error: 'Work order not found' });

  const { status } = req.body;
  if (!VALID_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${VALID_STATUSES.join(', ')}` });
  }

  const updates = { status };
  if (status === 'in_progress' && !wo.started_at) updates.started_at = new Date().toISOString();
  if (status === 'completed'  && !wo.completed_at) updates.completed_at = new Date().toISOString();

  db.prepare(`
    UPDATE work_orders SET status=?, started_at=?, completed_at=? WHERE id=?
  `).run(updates.status, updates.started_at ?? wo.started_at, updates.completed_at ?? wo.completed_at, wo.id);

  log(req.shop_id, req.user.user_id, 'status_changed', 'work_order', wo.id, { from: wo.status, to: status }, req.ip);
  res.json(db.prepare('SELECT * FROM work_orders WHERE id = ?').get(wo.id));
});

// ─── Delete ───────────────────────────────────────────────────────────────────

router.delete('/:id', (req, res) => {
  const wo = getWorkOrder(req.params.id, req.shop_id);
  if (!wo) return res.status(404).json({ error: 'Work order not found' });

  db.prepare('DELETE FROM work_orders WHERE id = ?').run(wo.id);
  log(req.shop_id, req.user.user_id, 'deleted_work_order', 'work_order', wo.id, null, req.ip);
  res.json({ message: 'Work order deleted' });
});

// ─── Line Items ───────────────────────────────────────────────────────────────

router.get('/:id/items', (req, res) => {
  const wo = getWorkOrder(req.params.id, req.shop_id);
  if (!wo) return res.status(404).json({ error: 'Work order not found' });
  res.json(db.prepare('SELECT * FROM work_order_items WHERE work_order_id = ?').all(wo.id));
});

router.post('/:id/items', (req, res) => {
  const wo = getWorkOrder(req.params.id, req.shop_id);
  if (!wo) return res.status(404).json({ error: 'Work order not found' });

  const { type, description, quantity, unit_price, cost, taxable } = req.body;
  if (!type || !description) return res.status(400).json({ error: 'type and description are required' });
  if (!['part', 'labor', 'fee', 'sublet'].includes(type)) {
    return res.status(400).json({ error: 'type must be: part | labor | fee | sublet' });
  }
  if (quantity !== undefined && Number(quantity) <= 0) {
    return res.status(400).json({ error: 'quantity must be greater than 0' });
  }
  if (unit_price !== undefined && Number(unit_price) < 0) {
    return res.status(400).json({ error: 'unit_price cannot be negative' });
  }

  const result = db.prepare(`
    INSERT INTO work_order_items (work_order_id, type, description, quantity, unit_price, cost, taxable)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(wo.id, type, description, quantity || 1, unit_price || 0, cost || 0, taxable !== false ? 1 : 0);

  res.status(201).json(db.prepare('SELECT * FROM work_order_items WHERE id = ?').get(result.lastInsertRowid));
});

router.put('/:id/items/:iid', (req, res) => {
  const wo   = getWorkOrder(req.params.id, req.shop_id);
  if (!wo) return res.status(404).json({ error: 'Work order not found' });
  const item = db.prepare('SELECT * FROM work_order_items WHERE id = ? AND work_order_id = ?').get(req.params.iid, wo.id);
  if (!item) return res.status(404).json({ error: 'Line item not found' });

  const { type, description, quantity, unit_price, cost, taxable } = req.body;
  const newQty   = quantity   !== undefined ? Number(quantity)   : item.quantity;
  const newPrice = unit_price !== undefined ? Number(unit_price) : item.unit_price;
  if (newQty <= 0)  return res.status(400).json({ error: 'quantity must be greater than 0' });
  if (newPrice < 0) return res.status(400).json({ error: 'unit_price cannot be negative' });

  db.prepare(`
    UPDATE work_order_items SET type=?, description=?, quantity=?, unit_price=?, cost=?, taxable=?
    WHERE id=?
  `).run(
    type        ?? item.type,
    description ?? item.description,
    newQty,
    newPrice,
    cost        ?? item.cost,
    taxable     !== undefined ? (taxable ? 1 : 0) : item.taxable,
    item.id,
  );

  res.json(db.prepare('SELECT * FROM work_order_items WHERE id = ?').get(item.id));
});

router.delete('/:id/items/:iid', (req, res) => {
  const wo   = getWorkOrder(req.params.id, req.shop_id);
  if (!wo) return res.status(404).json({ error: 'Work order not found' });
  const item = db.prepare('SELECT * FROM work_order_items WHERE id = ? AND work_order_id = ?').get(req.params.iid, wo.id);
  if (!item) return res.status(404).json({ error: 'Line item not found' });

  db.prepare('DELETE FROM work_order_items WHERE id = ?').run(item.id);
  res.json({ message: 'Line item removed' });
});

// ─── Time Tracking ────────────────────────────────────────────────────────────

router.post('/:id/clock-in', (req, res) => {
  const wo = getWorkOrder(req.params.id, req.shop_id);
  if (!wo) return res.status(404).json({ error: 'Work order not found' });

  const { technician_id, notes } = req.body;
  if (!technician_id) return res.status(400).json({ error: 'technician_id is required' });

  // Check not already clocked in
  const open = db.prepare(`
    SELECT id FROM time_entries
    WHERE work_order_id = ? AND technician_id = ? AND clocked_out_at IS NULL
  `).get(wo.id, technician_id);
  if (open) return res.status(409).json({ error: 'Already clocked in to this work order' });

  const result = db.prepare(`
    INSERT INTO time_entries (work_order_id, technician_id, clocked_in_at, notes)
    VALUES (?, ?, datetime('now'), ?)
  `).run(wo.id, technician_id, notes || null);

  // Auto-update work order status to in_progress if still scheduled
  if (wo.status === 'scheduled') {
    db.prepare("UPDATE work_orders SET status='in_progress', started_at=datetime('now') WHERE id=?").run(wo.id);
  }

  res.status(201).json(db.prepare('SELECT * FROM time_entries WHERE id = ?').get(result.lastInsertRowid));
});

router.post('/:id/clock-out', (req, res) => {
  const wo = getWorkOrder(req.params.id, req.shop_id);
  if (!wo) return res.status(404).json({ error: 'Work order not found' });

  const { technician_id } = req.body;
  if (!technician_id) return res.status(400).json({ error: 'technician_id is required' });

  const open = db.prepare(`
    SELECT * FROM time_entries
    WHERE work_order_id = ? AND technician_id = ? AND clocked_out_at IS NULL
    ORDER BY clocked_in_at DESC LIMIT 1
  `).get(wo.id, technician_id);
  if (!open) return res.status(409).json({ error: 'Not currently clocked in' });

  db.prepare("UPDATE time_entries SET clocked_out_at = datetime('now') WHERE id = ?").run(open.id);
  res.json(db.prepare('SELECT * FROM time_entries WHERE id = ?').get(open.id));
});

router.get('/:id/time-entries', (req, res) => {
  const wo = getWorkOrder(req.params.id, req.shop_id);
  if (!wo) return res.status(404).json({ error: 'Work order not found' });

  const entries = db.prepare(`
    SELECT te.*, t.name AS technician_name, t.hourly_rate,
           ROUND((julianday(COALESCE(te.clocked_out_at, datetime('now')))
                  - julianday(te.clocked_in_at)) * 24, 2) AS hours
    FROM time_entries te
    JOIN technicians t ON t.id = te.technician_id
    WHERE te.work_order_id = ?
    ORDER BY te.clocked_in_at
  `).all(wo.id);

  res.json(entries);
});

module.exports = router;
