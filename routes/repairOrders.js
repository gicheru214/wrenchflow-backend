/**
 * Repair Orders routes
 * "Create, sign, and send repair agreements"
 *
 * GET    /repair-orders              – list all for shop
 * POST   /repair-orders              – create new
 * GET    /repair-orders/:id          – get single
 * PUT    /repair-orders/:id          – update
 * DELETE /repair-orders/:id          – delete
 * POST   /repair-orders/:id/send     – generate signing link
 * GET    /repair-orders/sign/:token  – PUBLIC: get RO for signing
 * POST   /repair-orders/sign/:token  – PUBLIC: customer signs RO
 */
const router  = require('express').Router();
const crypto  = require('crypto');
const { db, log } = require('../db');
const { requireAuth } = require('../middleware/auth');

// ─── Public signing endpoints (no auth) ──────────────────────────────────────

router.get('/sign/:token', (req, res) => {
  const ro = db.prepare(
    'SELECT * FROM repair_orders WHERE signing_token = ?'
  ).get(req.params.token);
  if (!ro) return res.status(404).json({ error: 'Repair order not found' });
  res.json(ro);
});

router.post('/sign/:token', (req, res) => {
  const ro = db.prepare(
    'SELECT * FROM repair_orders WHERE signing_token = ?'
  ).get(req.params.token);
  if (!ro) return res.status(404).json({ error: 'Repair order not found' });
  if (ro.status === 'signed') return res.status(400).json({ error: 'Already signed' });

  const { signature_data } = req.body;
  db.prepare(`
    UPDATE repair_orders SET status='signed', signed_at=datetime('now'), signature_data=?
    WHERE id=?
  `).run(signature_data || null, ro.id);

  res.json(db.prepare('SELECT * FROM repair_orders WHERE id=?').get(ro.id));
});

// ─── Auth required below ──────────────────────────────────────────────────────
router.use(requireAuth);

function genRoNumber() {
  return 'RO-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

// List
router.get('/', (req, res) => {
  const { status } = req.query;
  let query = 'SELECT * FROM repair_orders WHERE shop_id = ?';
  const args = [req.shop_id];
  if (status) { query += ' AND status = ?'; args.push(status); }
  query += ' ORDER BY created_at DESC';
  res.json(db.prepare(query).all(...args));
});

// Create
router.post('/', (req, res) => {
  const {
    customer_name, customer_phone,
    vehicle_year, vehicle_make, vehicle_model,
    repair_description, amount,
  } = req.body;

  if (!customer_name) return res.status(400).json({ error: 'customer_name required' });
  if (!repair_description) return res.status(400).json({ error: 'repair_description required' });

  const number        = genRoNumber();
  const signing_token = crypto.randomBytes(16).toString('hex');

  const { lastInsertRowid } = db.prepare(`
    INSERT INTO repair_orders
      (shop_id, number, customer_name, customer_phone,
       vehicle_year, vehicle_make, vehicle_model,
       repair_description, amount, signing_token)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    req.shop_id, number, customer_name, customer_phone || null,
    vehicle_year || null, vehicle_make || null, vehicle_model || null,
    repair_description, amount || 0, signing_token,
  );

  const ro = db.prepare('SELECT * FROM repair_orders WHERE id=?').get(lastInsertRowid);
  log(req.shop_id, req.user.user_id, 'created_repair_order', 'repair_order', ro.id, null, req.ip);
  res.status(201).json(ro);
});

// Get single
router.get('/:id', (req, res) => {
  const ro = db.prepare(
    'SELECT * FROM repair_orders WHERE id=? AND shop_id=?'
  ).get(req.params.id, req.shop_id);
  if (!ro) return res.status(404).json({ error: 'Not found' });
  res.json(ro);
});

// Update
router.put('/:id', (req, res) => {
  const ro = db.prepare(
    'SELECT * FROM repair_orders WHERE id=? AND shop_id=?'
  ).get(req.params.id, req.shop_id);
  if (!ro) return res.status(404).json({ error: 'Not found' });

  const {
    customer_name, customer_phone,
    vehicle_year, vehicle_make, vehicle_model,
    repair_description, amount,
  } = req.body;

  db.prepare(`
    UPDATE repair_orders SET
      customer_name=?, customer_phone=?,
      vehicle_year=?, vehicle_make=?, vehicle_model=?,
      repair_description=?, amount=?
    WHERE id=?
  `).run(
    customer_name      ?? ro.customer_name,
    customer_phone     ?? ro.customer_phone,
    vehicle_year       ?? ro.vehicle_year,
    vehicle_make       ?? ro.vehicle_make,
    vehicle_model      ?? ro.vehicle_model,
    repair_description ?? ro.repair_description,
    amount             ?? ro.amount,
    ro.id,
  );

  res.json(db.prepare('SELECT * FROM repair_orders WHERE id=?').get(ro.id));
});

// Delete
router.delete('/:id', (req, res) => {
  const ro = db.prepare(
    'SELECT * FROM repair_orders WHERE id=? AND shop_id=?'
  ).get(req.params.id, req.shop_id);
  if (!ro) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM repair_orders WHERE id=?').run(ro.id);
  res.json({ success: true });
});

// Send (returns signing link)
router.post('/:id/send', (req, res) => {
  const ro = db.prepare(
    'SELECT * FROM repair_orders WHERE id=? AND shop_id=?'
  ).get(req.params.id, req.shop_id);
  if (!ro) return res.status(404).json({ error: 'Not found' });

  const base = process.env.APP_URL || 'http://localhost:3001';
  const sign_url = `${base}/repair-orders/sign/${ro.signing_token}`;

  log(req.shop_id, req.user.user_id, 'sent_repair_order', 'repair_order', ro.id, null, req.ip);
  res.json({ ...ro, sign_url });
});

module.exports = router;
