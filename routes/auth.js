/**
 * Auth routes
 *
 * POST /auth/signup        – create shop + owner account (magic-link flow step 1)
 * POST /auth/verify-magic  – verify magic token, return JWT
 * POST /auth/login         – email + password login (for staff added later)
 * GET  /auth/me            – return current user info
 * POST /auth/invite        – owner invites a technician / manager
 */
const router  = require('express').Router();
const bcrypt  = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { db, log } = require('../db');
const { signToken, requireAuth } = require('../middleware/auth');

// ─── helpers ──────────────────────────────────────────────────────────────────

function generateMagicToken() {
  return uuidv4().replace(/-/g, '') + uuidv4().replace(/-/g, '');  // 64-char hex-ish
}

// In production you'd send an email here; we return the token so the
// frontend can simulate clicking the link during dev.
function sendMagicEmail(email, token) {
  console.log(`[Magic Link] To: ${email} | Token: ${token}`);
}

// ─── POST /auth/signup ────────────────────────────────────────────────────────
router.post('/signup', (req, res) => {
  const { email, business_name, work_type, ab_variant } = req.body;

  if (!email || !business_name) {
    return res.status(400).json({ error: 'email and business_name are required' });
  }

  const existingUser = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existingUser) {
    // Re-send magic link instead of erroring
    const token   = generateMagicToken();
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString(); // 15 min
    db.prepare('UPDATE users SET magic_token = ?, magic_token_expires = ? WHERE email = ?')
      .run(token, expires, email);
    sendMagicEmail(email, token);
    return res.json({ message: 'Magic link re-sent', dev_token: token });
  }

  const trialEnds = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const token     = generateMagicToken();
  const expires   = new Date(Date.now() + 15 * 60 * 1000).toISOString();

  const insertShop = db.prepare(`
    INSERT INTO shops (name, email, plan, trial_ends_at)
    VALUES (?, ?, 'trial', ?)
  `);
  const insertUser = db.prepare(`
    INSERT INTO users (shop_id, email, name, role, magic_token, magic_token_expires)
    VALUES (?, ?, ?, 'owner', ?, ?)
  `);

  // Also record as lead (mark converted immediately since they're signing up)
  const insertLead = db.prepare(`
    INSERT INTO leads (email, business_name, work_type, ab_variant, converted_at)
    VALUES (?, ?, ?, ?, datetime('now'))
  `);

  const runAll = db.transaction(() => {
    const shop = insertShop.run(business_name, email, trialEnds);
    const user = insertUser.run(shop.lastInsertRowid, email, business_name, token, expires);
    insertLead.run(email, business_name, work_type || null, ab_variant || null);
    return { shopId: shop.lastInsertRowid, userId: user.lastInsertRowid };
  });

  const { shopId, userId } = runAll();
  sendMagicEmail(email, token);
  log(shopId, userId, 'signup', 'shop', shopId, { business_name, work_type }, req.ip);

  res.status(201).json({
    message: 'Account created. Check your email for the magic link.',
    dev_token: token,   // remove in production
  });
});

// ─── POST /auth/verify-magic ──────────────────────────────────────────────────
router.post('/verify-magic', (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'token is required' });

  const user = db.prepare(`
    SELECT u.*, s.name AS shop_name
    FROM users u
    JOIN shops s ON s.id = u.shop_id
    WHERE u.magic_token = ?
  `).get(token);

  if (!user) return res.status(401).json({ error: 'Invalid magic link' });

  if (new Date(user.magic_token_expires) < new Date()) {
    return res.status(401).json({ error: 'Magic link has expired. Request a new one.' });
  }

  // Consume token
  db.prepare(`
    UPDATE users SET magic_token = NULL, magic_token_expires = NULL, last_login_at = datetime('now')
    WHERE id = ?
  `).run(user.id);

  const jwt = signToken({
    user_id: user.id,
    shop_id: user.shop_id,
    email:   user.email,
    role:    user.role,
  });

  log(user.shop_id, user.id, 'login_magic', 'user', user.id, null, req.ip);

  res.json({
    token: jwt,
    user: {
      id:        user.id,
      email:     user.email,
      name:      user.name,
      role:      user.role,
      shop_id:   user.shop_id,
      shop_name: user.shop_name,
    },
  });
});

// ─── POST /auth/login (email + password) ─────────────────────────────────────
router.post('/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'email and password are required' });
  }

  const user = db.prepare(`
    SELECT u.*, s.name AS shop_name
    FROM users u
    JOIN shops s ON s.id = u.shop_id
    WHERE u.email = ?
  `).get(email);

  if (!user || !user.password_hash) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const valid = bcrypt.compareSync(password, user.password_hash);
  if (!valid) return res.status(401).json({ error: 'Invalid credentials' });

  db.prepare('UPDATE users SET last_login_at = datetime("now") WHERE id = ?').run(user.id);

  const jwt = signToken({
    user_id: user.id,
    shop_id: user.shop_id,
    email:   user.email,
    role:    user.role,
  });

  log(user.shop_id, user.id, 'login_password', 'user', user.id, null, req.ip);

  res.json({
    token: jwt,
    user: {
      id:        user.id,
      email:     user.email,
      name:      user.name,
      role:      user.role,
      shop_id:   user.shop_id,
      shop_name: user.shop_name,
    },
  });
});

// ─── GET /auth/me ─────────────────────────────────────────────────────────────
router.get('/me', requireAuth, (req, res) => {
  const user = db.prepare(`
    SELECT u.id, u.email, u.name, u.role, u.last_login_at, u.created_at,
           s.id AS shop_id, s.name AS shop_name, s.plan, s.trial_ends_at
    FROM users u
    JOIN shops s ON s.id = u.shop_id
    WHERE u.id = ?
  `).get(req.user.user_id);

  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json(user);
});

// ─── POST /auth/set-password (first-time password set) ───────────────────────
router.post('/set-password', requireAuth, (req, res) => {
  const { password } = req.body;
  if (!password || password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }
  const hash = bcrypt.hashSync(password, 10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, req.user.user_id);
  res.json({ message: 'Password set successfully' });
});

// ─── POST /auth/invite (owner invites staff) ──────────────────────────────────
router.post('/invite', requireAuth, (req, res) => {
  const { email, name, role } = req.body;
  if (!email || !name) return res.status(400).json({ error: 'email and name are required' });
  if (!['manager', 'technician'].includes(role)) {
    return res.status(400).json({ error: 'role must be manager or technician' });
  }
  if (req.user.role !== 'owner' && req.user.role !== 'manager') {
    return res.status(403).json({ error: 'Only owners and managers can invite staff' });
  }

  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) return res.status(409).json({ error: 'User already exists' });

  const token   = generateMagicToken();
  const expires = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(); // 48h

  const user = db.prepare(`
    INSERT INTO users (shop_id, email, name, role, magic_token, magic_token_expires)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(req.shop_id, email, name, role, token, expires);

  sendMagicEmail(email, token);
  log(req.shop_id, req.user.user_id, 'invited_user', 'user', user.lastInsertRowid, { email, role }, req.ip);

  res.status(201).json({ message: 'Invite sent', dev_token: token });
});

module.exports = router;
