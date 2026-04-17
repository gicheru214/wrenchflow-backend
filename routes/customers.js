/**
 * Customer routes (scoped to authenticated shop)
 *
 * GET    /customers            – list customers (search + pagination)
 * POST   /customers            – create customer
 * GET    /customers/:id        – get customer + vehicles + recent visits
 * PUT    /customers/:id        – update customer
 * DELETE /customers/:id        – delete customer
 *
 * GET    /customers/:id/vehicles        – list customer's vehicles
 * POST   /customers/:id/vehicles        – add vehicle to customer
 * PUT    /customers/:id/vehicles/:vid   – update vehicle
 * DELETE /customers/:id/vehicles/:vid   – delete vehicle
 *
 * GET    /customers/:id/history         – full service history (all work orders)
 */
const router = require('express').Router();
const { db, log } = require('../db');
const { requireAuth } = require('../middleware/auth');

router.use(requireAuth);

// ─── Customers ────────────────────────────────────────────────────────────────

router.get('/', (req, res) => {
  const { search, limit = 50, offset = 0 } = req.query;
  let query  = `
    SELECT c.*,
           COUNT(DISTINCT v.id) AS vehicle_count,
           COUNT(DISTINCT wo.id) AS visit_count
    FROM customers c
    LEFT JOIN vehicles v  ON v.customer_id = c.id
    LEFT JOIN work_orders wo ON wo.customer_id = c.id
    WHERE c.shop_id = ?
  `;
  const args = [req.shop_id];

  if (search) {
    query += ` AND (c.first_name LIKE ? OR c.last_name LIKE ?
               OR c.email LIKE ? OR c.phone LIKE ?)`;
    const s = `%${search}%`;
    args.push(s, s, s, s);
  }

  query += ' GROUP BY c.id ORDER BY c.created_at DESC LIMIT ? OFFSET ?';
  args.push(Number(limit), Number(offset));

  const customers = db.prepare(query).all(...args);
  const total     = db.prepare(
    'SELECT COUNT(*) AS n FROM customers WHERE shop_id = ?'
  ).get(req.shop_id).n;

  res.json({ customers, total });
});

router.post('/', (req, res) => {
  const { first_name, last_name, email, phone, address, city, state, zip, notes } = req.body;
  if (!first_name || !last_name) {
    return res.status(400).json({ error: 'first_name and last_name are required' });
  }

  const result = db.prepare(`
    INSERT INTO customers (shop_id, first_name, last_name, email, phone, address, city, state, zip, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(req.shop_id, first_name, last_name, email || null, phone || null,
         address || null, city || null, state || null, zip || null, notes || null);

  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(result.lastInsertRowid);
  log(req.shop_id, req.user.user_id, 'created_customer', 'customer', customer.id, null, req.ip);
  res.status(201).json(customer);
});

router.get('/:id', (req, res) => {
  const customer = db.prepare(
    'SELECT * FROM customers WHERE id = ? AND shop_id = ?'
  ).get(req.params.id, req.shop_id);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });

  const vehicles = db.prepare(
    'SELECT * FROM vehicles WHERE customer_id = ? ORDER BY year DESC'
  ).all(customer.id);

  const recentVisits = db.prepare(`
    SELECT wo.id, wo.title, wo.status, wo.completed_at, wo.created_at,
           v.year, v.make, v.model,
           COALESCE(i.total, 0) AS invoice_total
    FROM work_orders wo
    LEFT JOIN vehicles v  ON v.id = wo.vehicle_id
    LEFT JOIN invoices i  ON i.work_order_id = wo.id AND i.type = 'invoice'
    WHERE wo.customer_id = ? AND wo.shop_id = ?
    ORDER BY wo.created_at DESC
    LIMIT 10
  `).all(customer.id, req.shop_id);

  res.json({ ...customer, vehicles, recent_visits: recentVisits });
});

router.put('/:id', (req, res) => {
  const customer = db.prepare(
    'SELECT * FROM customers WHERE id = ? AND shop_id = ?'
  ).get(req.params.id, req.shop_id);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });

  const { first_name, last_name, email, phone, address, city, state, zip, notes } = req.body;
  db.prepare(`
    UPDATE customers
    SET first_name=?, last_name=?, email=?, phone=?, address=?, city=?, state=?, zip=?, notes=?
    WHERE id=?
  `).run(
    first_name ?? customer.first_name,
    last_name  ?? customer.last_name,
    email      ?? customer.email,
    phone      ?? customer.phone,
    address    ?? customer.address,
    city       ?? customer.city,
    state      ?? customer.state,
    zip        ?? customer.zip,
    notes      ?? customer.notes,
    customer.id,
  );

  log(req.shop_id, req.user.user_id, 'updated_customer', 'customer', customer.id, null, req.ip);
  res.json(db.prepare('SELECT * FROM customers WHERE id = ?').get(customer.id));
});

router.delete('/:id', (req, res) => {
  const customer = db.prepare(
    'SELECT * FROM customers WHERE id = ? AND shop_id = ?'
  ).get(req.params.id, req.shop_id);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });

  db.prepare('DELETE FROM customers WHERE id = ?').run(customer.id);
  log(req.shop_id, req.user.user_id, 'deleted_customer', 'customer', customer.id, null, req.ip);
  res.json({ message: 'Customer deleted' });
});

// ─── Vehicles (nested under customer) ────────────────────────────────────────

router.get('/:id/vehicles', (req, res) => {
  const customer = db.prepare(
    'SELECT id FROM customers WHERE id = ? AND shop_id = ?'
  ).get(req.params.id, req.shop_id);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });

  const vehicles = db.prepare(
    'SELECT * FROM vehicles WHERE customer_id = ? ORDER BY year DESC'
  ).all(customer.id);
  res.json(vehicles);
});

router.post('/:id/vehicles', (req, res) => {
  const customer = db.prepare(
    'SELECT id FROM customers WHERE id = ? AND shop_id = ?'
  ).get(req.params.id, req.shop_id);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });

  const { vin, year, make, model, trim, color, license_plate, mileage, notes } = req.body;
  if (!make || !model) return res.status(400).json({ error: 'make and model are required' });

  const result = db.prepare(`
    INSERT INTO vehicles (shop_id, customer_id, vin, year, make, model, trim, color, license_plate, mileage, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(req.shop_id, customer.id, vin || null, year || null, make, model,
         trim || null, color || null, license_plate || null, mileage || 0, notes || null);

  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(result.lastInsertRowid);
  log(req.shop_id, req.user.user_id, 'added_vehicle', 'vehicle', vehicle.id, null, req.ip);
  res.status(201).json(vehicle);
});

router.put('/:id/vehicles/:vid', (req, res) => {
  const vehicle = db.prepare(
    'SELECT * FROM vehicles WHERE id = ? AND customer_id = ? AND shop_id = ?'
  ).get(req.params.vid, req.params.id, req.shop_id);
  if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });

  const { vin, year, make, model, trim, color, license_plate, mileage, notes } = req.body;
  db.prepare(`
    UPDATE vehicles
    SET vin=?, year=?, make=?, model=?, trim=?, color=?, license_plate=?, mileage=?, notes=?
    WHERE id=?
  `).run(
    vin           ?? vehicle.vin,
    year          ?? vehicle.year,
    make          ?? vehicle.make,
    model         ?? vehicle.model,
    trim          ?? vehicle.trim,
    color         ?? vehicle.color,
    license_plate ?? vehicle.license_plate,
    mileage       ?? vehicle.mileage,
    notes         ?? vehicle.notes,
    vehicle.id,
  );

  res.json(db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicle.id));
});

router.delete('/:id/vehicles/:vid', (req, res) => {
  const vehicle = db.prepare(
    'SELECT * FROM vehicles WHERE id = ? AND customer_id = ? AND shop_id = ?'
  ).get(req.params.vid, req.params.id, req.shop_id);
  if (!vehicle) return res.status(404).json({ error: 'Vehicle not found' });

  db.prepare('DELETE FROM vehicles WHERE id = ?').run(vehicle.id);
  res.json({ message: 'Vehicle removed' });
});

// ─── Full service history ─────────────────────────────────────────────────────

router.get('/:id/history', (req, res) => {
  const customer = db.prepare(
    'SELECT id FROM customers WHERE id = ? AND shop_id = ?'
  ).get(req.params.id, req.shop_id);
  if (!customer) return res.status(404).json({ error: 'Customer not found' });

  const history = db.prepare(`
    SELECT wo.*,
           v.year, v.make, v.model, v.license_plate,
           t.name AS technician_name,
           COALESCE(i.total, 0) AS invoice_total,
           i.status  AS invoice_status,
           i.id      AS invoice_id
    FROM work_orders wo
    LEFT JOIN vehicles  v ON v.id = wo.vehicle_id
    LEFT JOIN technicians t ON t.id = wo.technician_id
    LEFT JOIN invoices  i ON i.work_order_id = wo.id AND i.type = 'invoice'
    WHERE wo.customer_id = ? AND wo.shop_id = ?
    ORDER BY wo.created_at DESC
  `).all(customer.id, req.shop_id);

  res.json(history);
});

module.exports = router;
