/**
 * Inventory / Parts routes
 *
 * GET    /inventory                     – list parts (filter by category / low stock)
 * POST   /inventory                     – add part
 * GET    /inventory/:id                 – detail
 * PUT    /inventory/:id                 – update
 * DELETE /inventory/:id                 – delete
 * POST   /inventory/:id/adjust          – adjust quantity (receive / use / correct)
 * GET    /inventory/low-stock           – parts at or below reorder point
 *
 * GET    /inventory/purchase-orders     – list POs
 * POST   /inventory/purchase-orders     – create PO
 * GET    /inventory/purchase-orders/:id – PO detail + items
 * PATCH  /inventory/purchase-orders/:id/status – draft|sent|received|cancelled
 */
const router = require('express').Router();
const { db, log } = require('../db');
const { requireAuth } = require('../middleware/auth');

router.use(requireAuth);

// ─── Parts ────────────────────────────────────────────────────────────────────

router.get('/low-stock', (req, res) => {
  const parts = db.prepare(`
    SELECT * FROM parts
    WHERE shop_id = ? AND quantity <= reorder_point AND reorder_point > 0
    ORDER BY (reorder_point - quantity) DESC
  `).all(req.shop_id);
  res.json(parts);
});

router.get('/', (req, res) => {
  const { category, search, low_stock, limit = 100, offset = 0 } = req.query;

  let query  = 'SELECT * FROM parts WHERE shop_id = ?';
  const args = [req.shop_id];

  if (category)          { query += ' AND category = ?'; args.push(category); }
  if (low_stock === 'true') { query += ' AND quantity <= reorder_point AND reorder_point > 0'; }
  if (search) {
    query += ' AND (name LIKE ? OR sku LIKE ? OR description LIKE ?)';
    const s = `%${search}%`;
    args.push(s, s, s);
  }

  query += ' ORDER BY name LIMIT ? OFFSET ?';
  args.push(Number(limit), Number(offset));

  const parts = db.prepare(query).all(...args);
  const total = db.prepare('SELECT COUNT(*) AS n FROM parts WHERE shop_id = ?').get(req.shop_id).n;

  // Summary counts
  const lowStockCount = db.prepare(
    'SELECT COUNT(*) AS n FROM parts WHERE shop_id = ? AND quantity <= reorder_point AND reorder_point > 0'
  ).get(req.shop_id).n;

  res.json({ parts, total, low_stock_count: lowStockCount });
});

router.post('/', (req, res) => {
  const { sku, name, description, category, quantity, reorder_point, cost, price, supplier, location } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });

  const result = db.prepare(`
    INSERT INTO parts (shop_id, sku, name, description, category, quantity, reorder_point, cost, price, supplier, location)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    req.shop_id,
    sku           || null,
    name,
    description   || null,
    category      || null,
    quantity      || 0,
    reorder_point || 0,
    cost          || 0,
    price         || 0,
    supplier      || null,
    location      || null,
  );

  const part = db.prepare('SELECT * FROM parts WHERE id = ?').get(result.lastInsertRowid);
  log(req.shop_id, req.user.user_id, 'added_part', 'part', part.id, { name }, req.ip);
  res.status(201).json(part);
});

router.get('/:id', (req, res) => {
  const part = db.prepare('SELECT * FROM parts WHERE id = ? AND shop_id = ?').get(req.params.id, req.shop_id);
  if (!part) return res.status(404).json({ error: 'Part not found' });
  res.json(part);
});

router.put('/:id', (req, res) => {
  const part = db.prepare('SELECT * FROM parts WHERE id = ? AND shop_id = ?').get(req.params.id, req.shop_id);
  if (!part) return res.status(404).json({ error: 'Part not found' });

  const { sku, name, description, category, reorder_point, cost, price, supplier, location } = req.body;
  db.prepare(`
    UPDATE parts SET sku=?, name=?, description=?, category=?, reorder_point=?, cost=?, price=?, supplier=?, location=?
    WHERE id=?
  `).run(
    sku           ?? part.sku,
    name          ?? part.name,
    description   ?? part.description,
    category      ?? part.category,
    reorder_point ?? part.reorder_point,
    cost          ?? part.cost,
    price         ?? part.price,
    supplier      ?? part.supplier,
    location      ?? part.location,
    part.id,
  );

  res.json(db.prepare('SELECT * FROM parts WHERE id = ?').get(part.id));
});

router.delete('/:id', (req, res) => {
  const part = db.prepare('SELECT * FROM parts WHERE id = ? AND shop_id = ?').get(req.params.id, req.shop_id);
  if (!part) return res.status(404).json({ error: 'Part not found' });
  db.prepare('DELETE FROM parts WHERE id = ?').run(part.id);
  res.json({ message: 'Part deleted' });
});

// ─── Quantity adjustment ──────────────────────────────────────────────────────
router.post('/:id/adjust', (req, res) => {
  const part = db.prepare('SELECT * FROM parts WHERE id = ? AND shop_id = ?').get(req.params.id, req.shop_id);
  if (!part) return res.status(404).json({ error: 'Part not found' });

  const { delta, reason } = req.body; // delta can be negative (usage) or positive (receive)
  if (typeof delta !== 'number') return res.status(400).json({ error: 'delta (number) is required' });

  const newQty = Math.max(0, part.quantity + delta);
  db.prepare('UPDATE parts SET quantity = ? WHERE id = ?').run(newQty, part.id);

  log(req.shop_id, req.user.user_id, 'adjusted_inventory', 'part', part.id,
    { delta, reason: reason || null, new_qty: newQty }, req.ip);

  res.json({ ...part, quantity: newQty });
});

// ─── Purchase Orders ──────────────────────────────────────────────────────────

router.get('/purchase-orders', (req, res) => {
  const { status } = req.query;
  let query  = 'SELECT * FROM purchase_orders WHERE shop_id = ?';
  const args = [req.shop_id];
  if (status) { query += ' AND status = ?'; args.push(status); }
  query += ' ORDER BY created_at DESC';
  res.json(db.prepare(query).all(...args));
});

router.post('/purchase-orders', (req, res) => {
  const { supplier, notes, items = [] } = req.body;
  if (!supplier) return res.status(400).json({ error: 'supplier is required' });

  const insertPO = db.prepare(`
    INSERT INTO purchase_orders (shop_id, supplier, notes) VALUES (?, ?, ?)
  `);
  const insertItem = db.prepare(`
    INSERT INTO purchase_order_items (purchase_order_id, part_id, description, quantity, unit_cost, total)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const run = db.transaction(() => {
    const po = insertPO.run(req.shop_id, supplier, notes || null);
    let total = 0;
    for (const item of items) {
      const lineTotal = +((item.quantity || 1) * (item.unit_cost || 0)).toFixed(2);
      total += lineTotal;
      insertItem.run(po.lastInsertRowid, item.part_id || null, item.description || '', item.quantity || 1, item.unit_cost || 0, lineTotal);
    }
    db.prepare('UPDATE purchase_orders SET total = ? WHERE id = ?').run(+total.toFixed(2), po.lastInsertRowid);
    return po.lastInsertRowid;
  });

  const id = run();
  res.status(201).json(db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(id));
});

router.get('/purchase-orders/:id', (req, res) => {
  const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ? AND shop_id = ?').get(req.params.id, req.shop_id);
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });

  const items = db.prepare(`
    SELECT poi.*, p.name AS part_name, p.sku
    FROM purchase_order_items poi
    LEFT JOIN parts p ON p.id = poi.part_id
    WHERE poi.purchase_order_id = ?
  `).all(po.id);

  res.json({ ...po, items });
});

router.patch('/purchase-orders/:id/status', (req, res) => {
  const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ? AND shop_id = ?').get(req.params.id, req.shop_id);
  if (!po) return res.status(404).json({ error: 'Purchase order not found' });

  const VALID = ['draft', 'sent', 'received', 'cancelled'];
  const { status } = req.body;
  if (!VALID.includes(status)) return res.status(400).json({ error: `status must be: ${VALID.join(', ')}` });

  const updates = { status };
  if (status === 'sent')     updates.ordered_at   = new Date().toISOString();
  if (status === 'received') updates.received_at  = new Date().toISOString();

  db.prepare('UPDATE purchase_orders SET status=?, ordered_at=?, received_at=? WHERE id=?')
    .run(updates.status, updates.ordered_at ?? po.ordered_at, updates.received_at ?? po.received_at, po.id);

  // Auto-increase inventory quantities when PO is received
  if (status === 'received') {
    const items = db.prepare('SELECT * FROM purchase_order_items WHERE purchase_order_id = ?').all(po.id);
    for (const item of items) {
      if (item.part_id) {
        db.prepare('UPDATE parts SET quantity = quantity + ? WHERE id = ?').run(item.quantity, item.part_id);
      }
    }
  }

  log(req.shop_id, req.user.user_id, 'po_status_changed', 'purchase_order', po.id,
    { from: po.status, to: status }, req.ip);

  res.json(db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(po.id));
});

module.exports = router;
