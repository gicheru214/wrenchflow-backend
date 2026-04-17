/**
 * Leads routes
 *
 * POST /leads            – capture a landing page lead (no auth required)
 * GET  /leads            – list all leads (admin only)
 * GET  /leads/:id        – get a single lead
 * PATCH /leads/:id       – update lead (mark converted, add notes)
 * GET  /leads/stats      – lead counts, conversion rate
 */
const router = require('express').Router();
const { db, log } = require('../db');
const { requireAuth, requireRole } = require('../middleware/auth');

// ─── POST /leads (public – landing page CTA capture) ─────────────────────────
router.post('/', (req, res) => {
  const { email, name, phone, business_name, work_type, ab_variant, source } = req.body;
  if (!email) return res.status(400).json({ error: 'email is required' });

  // Don't error on duplicate – just update timestamp so we track re-engagement
  const existing = db.prepare('SELECT id FROM leads WHERE email = ?').get(email);
  if (existing) {
    return res.json({ message: 'Already on the list', id: existing.id });
  }

  const lead = db.prepare(`
    INSERT INTO leads (email, name, phone, business_name, work_type, ab_variant, source, ip, user_agent)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    email,
    name          || null,
    phone         || null,
    business_name || null,
    work_type     || null,
    ab_variant    || null,
    source        || 'landing',
    req.ip,
    req.headers['user-agent'] || null,
  );

  res.status(201).json({ message: 'Lead captured', id: lead.lastInsertRowid });
});

// ─── GET /leads (admin) ───────────────────────────────────────────────────────
router.get('/', ...requireRole('owner', 'manager'), (req, res) => {
  const { converted, search, limit = 100, offset = 0 } = req.query;

  let query  = 'SELECT * FROM leads WHERE 1=1';
  const args = [];

  if (converted === 'true') {
    query += ' AND converted_at IS NOT NULL';
  } else if (converted === 'false') {
    query += ' AND converted_at IS NULL';
  }

  if (search) {
    query += ' AND (email LIKE ? OR business_name LIKE ?)';
    args.push(`%${search}%`, `%${search}%`);
  }

  query += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
  args.push(Number(limit), Number(offset));

  const leads = db.prepare(query).all(...args);
  const total = db.prepare('SELECT COUNT(*) AS n FROM leads').get().n;

  res.json({ leads, total });
});

// ─── GET /leads/stats ─────────────────────────────────────────────────────────
router.get('/stats', ...requireRole('owner', 'manager'), (req, res) => {
  const stats = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN converted_at IS NOT NULL THEN 1 ELSE 0 END) AS converted,
      SUM(CASE WHEN ab_variant = 'A' THEN 1 ELSE 0 END) AS variant_a,
      SUM(CASE WHEN ab_variant = 'B' THEN 1 ELSE 0 END) AS variant_b,
      SUM(CASE WHEN date(created_at) = date('now') THEN 1 ELSE 0 END) AS today
    FROM leads
  `).get();

  stats.conversion_rate = stats.total > 0
    ? ((stats.converted / stats.total) * 100).toFixed(1) + '%'
    : '0%';

  res.json(stats);
});

// ─── GET /leads/:id ───────────────────────────────────────────────────────────
router.get('/:id', ...requireRole('owner', 'manager'), (req, res) => {
  const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(req.params.id);
  if (!lead) return res.status(404).json({ error: 'Lead not found' });
  res.json(lead);
});

// ─── PATCH /leads/:id ─────────────────────────────────────────────────────────
router.patch('/:id', ...requireRole('owner', 'manager'), (req, res) => {
  const lead = db.prepare('SELECT * FROM leads WHERE id = ?').get(req.params.id);
  if (!lead) return res.status(404).json({ error: 'Lead not found' });

  const { converted } = req.body;
  if (converted === true) {
    db.prepare("UPDATE leads SET converted_at = datetime('now') WHERE id = ?").run(lead.id);
  }

  res.json(db.prepare('SELECT * FROM leads WHERE id = ?').get(lead.id));
});

module.exports = router;
