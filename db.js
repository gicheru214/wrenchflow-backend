const Database = require('better-sqlite3');
const path = require('path');

const db = new Database(path.join(__dirname, 'wrenchflow.db'));

// Enable WAL mode for better performance
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function initDb() {
  db.exec(`
    -- ───────────────────────────────────────────────
    -- SHOPS (multi-tenant root entity)
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS shops (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT    NOT NULL,
      email       TEXT    UNIQUE NOT NULL,
      phone       TEXT,
      address     TEXT,
      city        TEXT,
      state       TEXT,
      zip         TEXT,
      logo_url    TEXT,
      plan        TEXT    DEFAULT 'trial',   -- trial | pro
      trial_ends_at TEXT,
      tax_rate    REAL    DEFAULT 0,
      created_at  TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- USERS (staff accounts linked to a shop)
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS users (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id              INTEGER REFERENCES shops(id) ON DELETE CASCADE,
      email                TEXT    UNIQUE NOT NULL,
      password_hash        TEXT,
      name                 TEXT,
      role                 TEXT    DEFAULT 'owner',  -- owner | manager | technician
      magic_token          TEXT,
      magic_token_expires  TEXT,
      last_login_at        TEXT,
      created_at           TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- LEADS (trial signup capture from landing page)
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS leads (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      email         TEXT    NOT NULL,
      name          TEXT,
      phone         TEXT,
      business_name TEXT,
      work_type     TEXT,   -- shop | mobile | both
      source        TEXT    DEFAULT 'landing',
      ab_variant    TEXT,   -- A/B test variant label
      ip            TEXT,
      user_agent    TEXT,
      converted_at  TEXT,   -- set when they complete signup
      created_at    TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- CUSTOMERS
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS customers (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id     INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      first_name  TEXT    NOT NULL,
      last_name   TEXT    NOT NULL,
      email       TEXT,
      phone       TEXT,
      address     TEXT,
      city        TEXT,
      state       TEXT,
      zip         TEXT,
      notes       TEXT,
      created_at  TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- VEHICLES
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS vehicles (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id       INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      customer_id   INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      vin           TEXT,
      year          INTEGER,
      make          TEXT,
      model         TEXT,
      trim          TEXT,
      color         TEXT,
      license_plate TEXT,
      mileage       INTEGER DEFAULT 0,
      notes         TEXT,
      created_at    TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- TECHNICIANS
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS technicians (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id      INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      user_id      INTEGER REFERENCES users(id),
      name         TEXT    NOT NULL,
      email        TEXT,
      phone        TEXT,
      hourly_rate  REAL    DEFAULT 0,
      active       INTEGER DEFAULT 1,
      color        TEXT    DEFAULT '#3B82F6',  -- calendar display color
      created_at   TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- WORK ORDERS
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS work_orders (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id         INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      customer_id     INTEGER REFERENCES customers(id),
      vehicle_id      INTEGER REFERENCES vehicles(id),
      technician_id   INTEGER REFERENCES technicians(id),
      status          TEXT    DEFAULT 'scheduled',
        -- scheduled | in_progress | awaiting_parts | awaiting_approval | completed | cancelled
      title           TEXT    NOT NULL,
      description     TEXT,
      customer_concern TEXT,
      internal_notes  TEXT,
      mileage_in      INTEGER,
      mileage_out     INTEGER,
      scheduled_at    TEXT,
      started_at      TEXT,
      completed_at    TEXT,
      created_at      TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- WORK ORDER LINE ITEMS (parts + labor)
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS work_order_items (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id  INTEGER NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
      type           TEXT    NOT NULL,  -- part | labor | fee | sublet
      description    TEXT    NOT NULL,
      quantity       REAL    DEFAULT 1,
      unit_price     REAL    DEFAULT 0,
      cost           REAL    DEFAULT 0, -- shop's cost (for margin tracking)
      taxable        INTEGER DEFAULT 1,
      created_at     TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- TECHNICIAN TIME TRACKING
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS time_entries (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id   INTEGER NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
      technician_id   INTEGER NOT NULL REFERENCES technicians(id),
      clocked_in_at   TEXT,
      clocked_out_at  TEXT,
      notes           TEXT,
      created_at      TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- INVOICES / ESTIMATES
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS invoices (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id          INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      work_order_id    INTEGER REFERENCES work_orders(id),
      customer_id      INTEGER REFERENCES customers(id),
      type             TEXT    DEFAULT 'estimate',  -- estimate | invoice
      status           TEXT    DEFAULT 'draft',
        -- draft | sent | approved | paid | overdue | void
      number           TEXT,
      subtotal         REAL    DEFAULT 0,
      tax_rate         REAL    DEFAULT 0,
      tax_amount       REAL    DEFAULT 0,
      discount_amount  REAL    DEFAULT 0,
      total            REAL    DEFAULT 0,
      amount_paid      REAL    DEFAULT 0,
      due_date         TEXT,
      paid_at          TEXT,
      notes            TEXT,
      terms            TEXT,
      signature_data   TEXT,   -- base64 signature image
      pay_link_token   TEXT    UNIQUE,
      sent_at          TEXT,
      reminder_sent_at TEXT,
      created_at       TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- INVOICE LINE ITEMS
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS invoice_items (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id  INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
      description TEXT    NOT NULL,
      quantity    REAL    DEFAULT 1,
      unit_price  REAL    DEFAULT 0,
      total       REAL    DEFAULT 0,
      taxable     INTEGER DEFAULT 1,
      created_at  TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- APPOINTMENTS / SCHEDULING
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS appointments (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id          INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      customer_id      INTEGER REFERENCES customers(id),
      vehicle_id       INTEGER REFERENCES vehicles(id),
      technician_id    INTEGER REFERENCES technicians(id),
      work_order_id    INTEGER REFERENCES work_orders(id),
      title            TEXT    NOT NULL,
      notes            TEXT,
      scheduled_at     TEXT    NOT NULL,
      duration_minutes INTEGER DEFAULT 60,
      status           TEXT    DEFAULT 'scheduled',
        -- scheduled | confirmed | completed | cancelled | no_show
      reminder_sent    INTEGER DEFAULT 0,
      booked_online    INTEGER DEFAULT 0,
      created_at       TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- PARTS / INVENTORY
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS parts (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id        INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      sku            TEXT,
      name           TEXT    NOT NULL,
      description    TEXT,
      category       TEXT,
      quantity       REAL    DEFAULT 0,
      reorder_point  REAL    DEFAULT 0,
      cost           REAL    DEFAULT 0,
      price          REAL    DEFAULT 0,
      supplier       TEXT,
      location       TEXT,   -- bin/shelf location
      created_at     TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- PURCHASE ORDERS (to suppliers)
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS purchase_orders (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id      INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      supplier     TEXT    NOT NULL,
      status       TEXT    DEFAULT 'draft',  -- draft | sent | received | cancelled
      total        REAL    DEFAULT 0,
      notes        TEXT,
      ordered_at   TEXT,
      received_at  TEXT,
      created_at   TEXT    DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS purchase_order_items (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
      part_id           INTEGER REFERENCES parts(id),
      description       TEXT    NOT NULL,
      quantity          REAL    DEFAULT 1,
      unit_cost         REAL    DEFAULT 0,
      total             REAL    DEFAULT 0,
      created_at        TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- REPAIR ORDERS (repair authorization forms)
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS repair_orders (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id           INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
      number            TEXT    NOT NULL,   -- e.g. RO-MNYEI4PE
      customer_name     TEXT    NOT NULL,
      customer_phone    TEXT,
      vehicle_year      INTEGER,
      vehicle_make      TEXT,
      vehicle_model     TEXT,
      repair_description TEXT   NOT NULL,
      amount            REAL    DEFAULT 0,
      status            TEXT    DEFAULT 'pending',  -- pending | signed
      signing_token     TEXT    UNIQUE,
      signed_at         TEXT,
      signature_data    TEXT,   -- base64 signature
      created_at        TEXT    DEFAULT (datetime('now'))
    );

    -- ───────────────────────────────────────────────
    -- ACTIVITY LOG (admin audit trail)
    -- ───────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS activity_log (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      shop_id       INTEGER REFERENCES shops(id),
      user_id       INTEGER REFERENCES users(id),
      action        TEXT    NOT NULL,   -- e.g. "created_invoice", "updated_work_order"
      resource_type TEXT,               -- e.g. "invoice", "work_order"
      resource_id   INTEGER,
      details       TEXT,               -- JSON string
      ip            TEXT,
      created_at    TEXT    DEFAULT (datetime('now'))
    );
  `);
}

function log(shopId, userId, action, resourceType, resourceId, details, ip) {
  db.prepare(`
    INSERT INTO activity_log (shop_id, user_id, action, resource_type, resource_id, details, ip)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(shopId, userId, action, resourceType, resourceId,
    details ? JSON.stringify(details) : null, ip || null);
}

module.exports = { db, initDb, log };
