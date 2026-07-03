/**
 * Gear Docket Backend – Clean Express + SQLite API
 *
 * Endpoints summary:
 *   POST   /auth/signup              Create shop + owner (magic link)
 *   POST   /auth/verify-magic        Consume magic token → JWT
 *   POST   /auth/login               Email + password login
 *   GET    /auth/me                  Current user info
 *   POST   /auth/set-password        Set password after magic-link signup
 *   POST   /auth/invite              Invite staff member
 *
 *   POST   /leads                    Capture landing-page lead (public)
 *   GET    /leads                    List leads (admin)
 *   GET    /leads/stats              Lead conversion stats
 *
 *   GET/POST/PUT/DELETE /customers             Customer CRUD
 *   GET/POST/PUT/DELETE /customers/:id/vehicles  Vehicle CRUD
 *   GET                 /customers/:id/history   Full service history
 *
 *   GET/POST/PUT/DELETE /work-orders             Work order CRUD
 *   PATCH               /work-orders/:id/status  Status change
 *   GET/POST/PUT/DELETE /work-orders/:id/items   Line items
 *   POST/GET            /work-orders/:id/clock-in|out|time-entries
 *
 *   GET    /invoices/pay/:token      Public pay link (no auth)
 *   GET/POST/PUT/DELETE /invoices    Estimate + invoice CRUD
 *   POST   /invoices/:id/convert     Estimate → Invoice
 *   POST   /invoices/:id/send        Send invoice
 *   POST   /invoices/:id/record-payment
 *   POST   /invoices/:id/signature
 *   POST   /invoices/:id/reminder
 *
 *   GET/POST/PUT/DELETE /technicians              Technician CRUD
 *   GET                 /technicians/:id/schedule
 *   GET                 /technicians/:id/time
 *
 *   POST   /appointments/book         Public online booking
 *   GET/POST/PUT/DELETE /appointments  Appointment CRUD
 *   PATCH  /appointments/:id/status
 *
 *   GET    /inventory                 Parts list
 *   GET    /inventory/low-stock       Low stock alert
 *   POST/PUT/DELETE /inventory        Parts CRUD
 *   POST   /inventory/:id/adjust      Quantity adjustment
 *   GET/POST /inventory/purchase-orders
 *   GET    /inventory/purchase-orders/:id
 *   PATCH  /inventory/purchase-orders/:id/status
 *
 *   GET    /reports/dashboard
 *   GET    /reports/revenue
 *   GET    /reports/revenue-by-service
 *   GET    /reports/technicians
 *   GET    /reports/parts-margin
 *   GET    /reports/aro
 *   GET    /reports/customers
 *
 *   GET    /admin/shop
 *   PUT    /admin/shop
 *   GET    /admin/users
 *   GET    /admin/activity
 *   GET    /admin/stats
 */
const express = require('express');
const cors    = require('cors');
const { initDb } = require('./db');

const app  = express();
const PORT = process.env.PORT || 3001;

// ─── Middleware ───────────────────────────────────────────────────────────────
if (!process.env.CORS_ORIGIN && process.env.NODE_ENV === 'production') {
  throw new Error('CORS_ORIGIN environment variable is required in production');
}

app.use(cors({
  origin: process.env.CORS_ORIGIN || '*',
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.use(express.json({ limit: '5mb' }));  // 5mb to accommodate base64 signatures
app.use(express.urlencoded({ extended: true }));

// ─── Initialize DB ────────────────────────────────────────────────────────────
initDb();
console.log('✓ Database initialized');

// ─── Routes ───────────────────────────────────────────────────────────────────
app.use('/auth',         require('./routes/auth'));
app.use('/leads',        require('./routes/leads'));
app.use('/customers',    require('./routes/customers'));
app.use('/work-orders',   require('./routes/workOrders'));
app.use('/repair-orders', require('./routes/repairOrders'));
app.use('/invoices',     require('./routes/invoices'));
app.use('/technicians',  require('./routes/technicians'));
app.use('/appointments', require('./routes/appointments'));
app.use('/inventory',    require('./routes/inventory'));
app.use('/reports',      require('./routes/reports'));
app.use('/admin',        require('./routes/admin'));

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'Gear Docket API',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
  });
});

// ─── 404 ──────────────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: `Route ${req.method} ${req.path} not found` });
});

// ─── Global error handler ─────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error('[Error]', err.message, err.stack);
  const isDev = process.env.NODE_ENV !== 'production';
  res.status(err.status || 500).json({
    error: isDev ? (err.message || 'Internal server error') : 'Internal server error',
  });
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n🔧 Gear Docket API running on http://localhost:${PORT}`);
  console.log(`   Health: http://localhost:${PORT}/health\n`);
});

module.exports = app;
