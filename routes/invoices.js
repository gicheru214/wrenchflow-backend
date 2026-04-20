/**
 * Invoice / Estimate routes
 *
 * GET    /invoices                        – list (filter by type/status)
 * POST   /invoices                        – create estimate or invoice
 * GET    /invoices/:id                    – detail + line items
 * PUT    /invoices/:id                    – update
 * DELETE /invoices/:id                    – void/delete
 *
 * POST   /invoices/:id/convert            – convert estimate → invoice
 * POST   /invoices/:id/send               – mark sent (would email in prod)
 * POST   /invoices/:id/record-payment     – record payment (amount + method)
 * POST   /invoices/:id/signature          – save digital signature
 * GET    /invoices/pay/:token             – public pay-link endpoint (no auth)
 * POST   /invoices/:id/reminder           – send payment reminder
 *
 * GET    /invoices/:id/items              – list line items
 * POST   /invoices/:id/items              – add line item
 * PUT    /invoices/:id/items/:iid         – update line item
 * DELETE /invoices/:id/items/:iid         – remove line item
 */
const router  = require('express').Router();
const { v4: uuidv4 } = require('uuid');
const { db, log } = require('../db');
const { requireAuth } = require('../middleware/auth');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function nextInvoiceNumber(shopId, type) {
  const prefix = type === 'estimate' ? 'EST' : 'INV';
  const count  = db.prepare(
    "SELECT COUNT(*) AS n FROM invoices WHERE shop_id = ? AND type = ?"
  ).get(shopId, type).n;
  return `${prefix}-${String(count + 1).padStart(4, '0')}`;
}

function recalculate(invoiceId) {
  const items    = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(invoiceId);
  const invoice  = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
  const subtotal = items.reduce((s, i) => s + i.total, 0);
  const taxable  = items.filter(i => i.taxable).reduce((s, i) => s + i.total, 0);
  const taxAmt   = +(taxable * (invoice.tax_rate / 100)).toFixed(2);
  const total    = +(subtotal - invoice.discount_amount + taxAmt).toFixed(2);

  db.prepare(`
    UPDATE invoices SET subtotal=?, tax_amount=?, total=? WHERE id=?
  `).run(+subtotal.toFixed(2), taxAmt, total, invoiceId);
}

function getInvoice(id, shopId) {
  return db.prepare('SELECT * FROM invoices WHERE id = ? AND shop_id = ?').get(id, shopId);
}

// ─── Public pay-link (NO auth) ────────────────────────────────────────────────
router.get('/pay/:token', (req, res) => {
  const invoice = db.prepare('SELECT * FROM invoices WHERE pay_link_token = ?').get(req.params.token);
  if (!invoice) return res.status(404).json({ error: 'Payment link not found or expired' });
  if (invoice.status === 'paid') return res.json({ status: 'paid', message: 'This invoice has already been paid.' });

  const items = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(invoice.id);
  const shop  = db.prepare('SELECT id, name, email, phone, address FROM shops WHERE id = ?').get(invoice.shop_id);

  // Strip internal fields from public response
  const { pay_link_token, ...publicInvoice } = invoice;
  res.json({ ...publicInvoice, items, shop });
});

// ─── All routes below require auth ────────────────────────────────────────────
router.use(requireAuth);

// ─── List ─────────────────────────────────────────────────────────────────────
router.get('/', (req, res) => {
  const { type, status, customer_id, overdue, limit = 50, offset = 0 } = req.query;

  let query = `
    SELECT i.*,
           c.first_name || ' ' || c.last_name AS customer_name,
           c.email AS customer_email, c.phone AS customer_phone,
           wo.title AS work_order_title
    FROM invoices i
    LEFT JOIN customers  c  ON c.id = i.customer_id
    LEFT JOIN work_orders wo ON wo.id = i.work_order_id
    WHERE i.shop_id = ?
  `;
  const args = [req.shop_id];

  if (type)        { query += ' AND i.type = ?';        args.push(type); }
  if (status)      { query += ' AND i.status = ?';      args.push(status); }
  if (customer_id) { query += ' AND i.customer_id = ?'; args.push(customer_id); }
  if (overdue === 'true') {
    query += " AND i.status NOT IN ('paid','void') AND i.due_date < date('now')";
  }

  query += ' ORDER BY i.created_at DESC LIMIT ? OFFSET ?';
  args.push(Number(limit), Number(offset));

  const invoices = db.prepare(query).all(...args);
  const total    = db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE shop_id = ?').get(req.shop_id).n;

  res.json({ invoices, total });
});

// ─── Create ───────────────────────────────────────────────────────────────────
router.post('/', (req, res) => {
  const {
    type = 'estimate', work_order_id, customer_id,
    tax_rate = 0, discount_amount = 0, due_date, notes, terms, items = [],
  } = req.body;

  if (!['estimate', 'invoice'].includes(type)) {
    return res.status(400).json({ error: 'type must be estimate or invoice' });
  }

  const number = nextInvoiceNumber(req.shop_id, type);
  const token  = uuidv4().replace(/-/g, '');

  const insertInvoice = db.prepare(`
    INSERT INTO invoices
      (shop_id, work_order_id, customer_id, type, status, number,
       tax_rate, discount_amount, due_date, notes, terms, pay_link_token)
    VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertItem = db.prepare(`
    INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, total, taxable)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const run = db.transaction(() => {
    const inv = insertInvoice.run(
      req.shop_id,
      work_order_id    || null,
      customer_id      || null,
      type, number,
      tax_rate, discount_amount,
      due_date || null,
      notes    || null,
      terms    || null,
      token,
    );
    for (const item of items) {
      const total = +(item.quantity * item.unit_price).toFixed(2);
      insertItem.run(inv.lastInsertRowid, item.description, item.quantity || 1, item.unit_price || 0, total, item.taxable !== false ? 1 : 0);
    }
    return inv.lastInsertRowid;
  });

  const id = run();
  recalculate(id);
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
  log(req.shop_id, req.user.user_id, `created_${type}`, 'invoice', id, { number }, req.ip);
  res.status(201).json(invoice);
});

// ─── Detail ───────────────────────────────────────────────────────────────────
router.get('/:id', (req, res) => {
  const invoice = getInvoice(req.params.id, req.shop_id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

  const items    = db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(invoice.id);
  const customer = invoice.customer_id
    ? db.prepare('SELECT * FROM customers WHERE id = ?').get(invoice.customer_id)
    : null;

  res.json({ ...invoice, items, customer });
});

// ─── Update ───────────────────────────────────────────────────────────────────
router.put('/:id', (req, res) => {
  const invoice = getInvoice(req.params.id, req.shop_id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  if (invoice.status === 'paid') return res.status(400).json({ error: 'Cannot edit a paid invoice' });

  const { customer_id, tax_rate, discount_amount, due_date, notes, terms } = req.body;

  db.prepare(`
    UPDATE invoices SET customer_id=?, tax_rate=?, discount_amount=?, due_date=?, notes=?, terms=?
    WHERE id=?
  `).run(
    customer_id      ?? invoice.customer_id,
    tax_rate         ?? invoice.tax_rate,
    discount_amount  ?? invoice.discount_amount,
    due_date         ?? invoice.due_date,
    notes            ?? invoice.notes,
    terms            ?? invoice.terms,
    invoice.id,
  );

  recalculate(invoice.id);
  res.json(db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoice.id));
});

// ─── Convert estimate → invoice ───────────────────────────────────────────────
router.post('/:id/convert', (req, res) => {
  const invoice = getInvoice(req.params.id, req.shop_id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  if (invoice.type !== 'estimate') return res.status(400).json({ error: 'Only estimates can be converted' });

  const newNumber = nextInvoiceNumber(req.shop_id, 'invoice');
  db.prepare(`
    UPDATE invoices SET type='invoice', status='draft', number=? WHERE id=?
  `).run(newNumber, invoice.id);

  log(req.shop_id, req.user.user_id, 'converted_to_invoice', 'invoice', invoice.id, { new_number: newNumber }, req.ip);
  res.json(db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoice.id));
});

// ─── Send ─────────────────────────────────────────────────────────────────────
router.post('/:id/send', (req, res) => {
  const invoice = getInvoice(req.params.id, req.shop_id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

  db.prepare("UPDATE invoices SET status='sent', sent_at=datetime('now') WHERE id=?").run(invoice.id);
  // In production: send email/SMS with pay_link_token

  const pay_url = `${req.protocol}://${req.get('host')}/invoices/pay/${invoice.pay_link_token}`;
  log(req.shop_id, req.user.user_id, 'sent_invoice', 'invoice', invoice.id, null, req.ip);
  res.json({ message: 'Invoice sent', pay_url });
});

// ─── Record payment ───────────────────────────────────────────────────────────
router.post('/:id/record-payment', (req, res) => {
  // Verify the invoice exists and belongs to this shop before opening the transaction
  const check = getInvoice(req.params.id, req.shop_id);
  if (!check) return res.status(404).json({ error: 'Invoice not found' });

  const { amount, method = 'cash' } = req.body;
  if (!amount || amount <= 0) return res.status(400).json({ error: 'amount must be positive' });

  // Re-read amount_paid inside a transaction so concurrent requests can't
  // both read the same stale value and double-count the payment.
  const updatedInvoice = db.transaction(() => {
    const invoice = db.prepare('SELECT * FROM invoices WHERE id = ? AND shop_id = ?').get(req.params.id, req.shop_id);
    const newPaid   = +(invoice.amount_paid + amount).toFixed(2);
    const isPaid    = newPaid >= invoice.total;
    const newStatus = isPaid ? 'paid' : invoice.status;

    db.prepare(`
      UPDATE invoices SET amount_paid=?, status=?, paid_at=CASE WHEN ? THEN datetime('now') ELSE paid_at END
      WHERE id=?
    `).run(newPaid, newStatus, isPaid ? 1 : 0, invoice.id);

    return { id: invoice.id, isPaid };
  })();

  log(req.shop_id, req.user.user_id, 'payment_recorded', 'invoice', updatedInvoice.id,
    { amount, method, fully_paid: updatedInvoice.isPaid }, req.ip);

  res.json(db.prepare('SELECT * FROM invoices WHERE id = ?').get(updatedInvoice.id));
});

// ─── Digital signature ────────────────────────────────────────────────────────
router.post('/:id/signature', (req, res) => {
  const { token, signature_data } = req.body;
  let invoice;

  if (token) {
    // Public route via pay link
    invoice = db.prepare('SELECT * FROM invoices WHERE pay_link_token = ?').get(token);
  } else {
    invoice = getInvoice(req.params.id, req.shop_id);
  }

  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  if (!signature_data) return res.status(400).json({ error: 'signature_data is required' });

  db.prepare('UPDATE invoices SET signature_data=?, status=? WHERE id=?')
    .run(signature_data, invoice.type === 'estimate' ? 'approved' : invoice.status, invoice.id);

  res.json({ message: 'Signature saved' });
});

// ─── Send reminder ────────────────────────────────────────────────────────────
router.post('/:id/reminder', (req, res) => {
  const invoice = getInvoice(req.params.id, req.shop_id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  if (invoice.status === 'paid') return res.status(400).json({ error: 'Invoice already paid' });

  db.prepare("UPDATE invoices SET reminder_sent_at=datetime('now') WHERE id=?").run(invoice.id);
  // In production: send SMS/email reminder with pay link
  const pay_url = `${req.protocol}://${req.get('host')}/invoices/pay/${invoice.pay_link_token}`;

  log(req.shop_id, req.user.user_id, 'reminder_sent', 'invoice', invoice.id, null, req.ip);
  res.json({ message: 'Reminder sent', pay_url });
});

// ─── Void / Delete ────────────────────────────────────────────────────────────
router.delete('/:id', (req, res) => {
  const invoice = getInvoice(req.params.id, req.shop_id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  if (invoice.status === 'paid') return res.status(400).json({ error: 'Cannot delete a paid invoice — void it instead' });

  db.prepare("UPDATE invoices SET status='void' WHERE id=?").run(invoice.id);
  log(req.shop_id, req.user.user_id, 'voided_invoice', 'invoice', invoice.id, null, req.ip);
  res.json({ message: 'Invoice voided' });
});

// ─── Line Items ───────────────────────────────────────────────────────────────
router.get('/:id/items', (req, res) => {
  const invoice = getInvoice(req.params.id, req.shop_id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  res.json(db.prepare('SELECT * FROM invoice_items WHERE invoice_id = ?').all(invoice.id));
});

router.post('/:id/items', (req, res) => {
  const invoice = getInvoice(req.params.id, req.shop_id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });

  const { description, quantity = 1, unit_price = 0, taxable = true } = req.body;
  if (!description) return res.status(400).json({ error: 'description is required' });
  if (Number(quantity) <= 0) return res.status(400).json({ error: 'quantity must be greater than 0' });
  if (Number(unit_price) < 0) return res.status(400).json({ error: 'unit_price cannot be negative' });

  const total = +(quantity * unit_price).toFixed(2);
  const result = db.prepare(`
    INSERT INTO invoice_items (invoice_id, description, quantity, unit_price, total, taxable)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(invoice.id, description, quantity, unit_price, total, taxable ? 1 : 0);

  recalculate(invoice.id);
  res.status(201).json(db.prepare('SELECT * FROM invoice_items WHERE id = ?').get(result.lastInsertRowid));
});

router.put('/:id/items/:iid', (req, res) => {
  const invoice = getInvoice(req.params.id, req.shop_id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  const item = db.prepare('SELECT * FROM invoice_items WHERE id = ? AND invoice_id = ?').get(req.params.iid, invoice.id);
  if (!item) return res.status(404).json({ error: 'Line item not found' });

  const { description, quantity, unit_price, taxable } = req.body;
  const newQty   = quantity   !== undefined ? Number(quantity)   : item.quantity;
  const newPrice = unit_price !== undefined ? Number(unit_price) : item.unit_price;
  if (newQty <= 0)   return res.status(400).json({ error: 'quantity must be greater than 0' });
  if (newPrice < 0)  return res.status(400).json({ error: 'unit_price cannot be negative' });
  const total    = +(newQty * newPrice).toFixed(2);

  db.prepare('UPDATE invoice_items SET description=?, quantity=?, unit_price=?, total=?, taxable=? WHERE id=?')
    .run(description ?? item.description, newQty, newPrice, total, taxable !== undefined ? (taxable ? 1 : 0) : item.taxable, item.id);

  recalculate(invoice.id);
  res.json(db.prepare('SELECT * FROM invoice_items WHERE id = ?').get(item.id));
});

router.delete('/:id/items/:iid', (req, res) => {
  const invoice = getInvoice(req.params.id, req.shop_id);
  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  const item = db.prepare('SELECT * FROM invoice_items WHERE id = ? AND invoice_id = ?').get(req.params.iid, invoice.id);
  if (!item) return res.status(404).json({ error: 'Line item not found' });

  db.prepare('DELETE FROM invoice_items WHERE id = ?').run(item.id);
  recalculate(invoice.id);
  res.json({ message: 'Item removed' });
});

module.exports = router;
