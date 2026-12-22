import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS actors (
      id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('customer','restaurant','rider','admin')),
      name TEXT NOT NULL, email TEXT UNIQUE, password_hash TEXT, lat REAL, lng REAL
    );
    CREATE TABLE IF NOT EXISTS riders (
      rid INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL REFERENCES actors(id),
      capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 10),
      lat REAL, lng REAL, last_seen INTEGER
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS rider_geo USING rtree(rid,min_lat,max_lat,min_lng,max_lng);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES actors(id),
      restaurant_id TEXT NOT NULL REFERENCES actors(id), rider_id TEXT REFERENCES riders(id),
      status TEXT NOT NULL CHECK(status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
      payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(payment_status IN ('PENDING','PAID')),
      total_cents INTEGER NOT NULL CHECK(total_cents>0), items TEXT NOT NULL,
      pickup_lat REAL NOT NULL, pickup_lng REAL NOT NULL, dropoff_lat REAL NOT NULL, dropoff_lng REAL NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, ready_at INTEGER, assigned_at INTEGER,
      picked_up_at INTEGER, delivered_at INTEGER,
      idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, UNIQUE(customer_id,idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS orders_rider_active ON orders(rider_id,status);
    CREATE INDEX IF NOT EXISTS orders_customer ON orders(customer_id,created_at DESC);
    CREATE INDEX IF NOT EXISTS orders_restaurant ON orders(restaurant_id,created_at DESC);
    CREATE TABLE IF NOT EXISTS offers (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
      rider_id TEXT NOT NULL REFERENCES riders(id), status TEXT NOT NULL CHECK(status IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED')),
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS offer_one_pending ON offers(order_id) WHERE status='PENDING';
    CREATE UNIQUE INDEX IF NOT EXISTS offer_one_accepted ON offers(order_id) WHERE status='ACCEPTED';
    CREATE INDEX IF NOT EXISTS offers_rider ON offers(rider_id,status,expires_at);
    CREATE INDEX IF NOT EXISTS offers_order ON offers(order_id,created_at);
    CREATE TABLE IF NOT EXISTS jobs (
      order_id TEXT PRIMARY KEY REFERENCES orders(id), run_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      round_started_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS jobs_due ON jobs(run_at);
    CREATE TABLE IF NOT EXISTS payment_events (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), amount_cents INTEGER NOT NULL, processed_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS order_events (
      seq INTEGER PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id), event TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS order_events_order ON order_events(order_id,seq);
  `);
  const stmts = new Map();
  const stmt = sql => {
    if (!stmts.has(sql)) stmts.set(sql,raw.prepare(sql));
    return stmts.get(sql);
  };
  return {
    raw,
    get: (sql,...params) => stmt(sql).get(...params),
    all: (sql,...params) => stmt(sql).all(...params),
    run: (sql,...params) => stmt(sql).run(...params),
    tx(fn) {
      // All mutations of shared business state run synchronously in a single
      // database write transaction. SQLite serializes writers across processes.
      raw.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        if (result && typeof result.then === 'function') throw new Error('Transaction callbacks must be synchronous');
        raw.exec('COMMIT');
        return result;
      } catch(e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    },
    close: () => raw.close()
  };
}
export function audit(db, orderId, event, now=Date.now()) {
  db.run('INSERT INTO order_events(order_id,event,created_at) VALUES(?,?,?)',orderId,event,now);
}
