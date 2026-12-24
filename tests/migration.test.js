import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PGlite} from '@electric-sql/pglite';
import {openDb} from '../server/db.js';
import {migrateSqliteFile} from '../scripts/migrate-sqlite-to-postgres.js';
import {createPglitePool} from './pglite-pool.js';

test('SQLite importer preserves rows and leaves its source untouched',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'tomato-sqlite-import-'));
  const sourcePath=join(directory,'source.sqlite');
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const source=new DatabaseSync(sourcePath);
  source.exec(`
    CREATE TABLE actors(id TEXT,role TEXT,name TEXT,email TEXT,password_hash TEXT,lat REAL,lng REAL);
    CREATE TABLE riders(rid INTEGER,id TEXT,capacity INTEGER,lat REAL,lng REAL,last_seen INTEGER);
    CREATE TABLE orders(id TEXT,customer_id TEXT,restaurant_id TEXT,rider_id TEXT,status TEXT,payment_status TEXT,
      total_cents INTEGER,items TEXT,pickup_lat REAL,pickup_lng REAL,dropoff_lat REAL,dropoff_lng REAL,
      created_at INTEGER,updated_at INTEGER,ready_at INTEGER,assigned_at INTEGER,picked_up_at INTEGER,
      delivered_at INTEGER,idempotency_key TEXT,request_hash TEXT);
    CREATE TABLE offers(id TEXT,order_id TEXT,rider_id TEXT,status TEXT,created_at INTEGER,expires_at INTEGER);
    CREATE TABLE jobs(order_id TEXT,run_at INTEGER,attempts INTEGER,round_started_at INTEGER);
    CREATE TABLE payment_events(id TEXT,order_id TEXT,amount_cents INTEGER,processed_at INTEGER);
    CREATE TABLE order_events(seq INTEGER,order_id TEXT,event TEXT,created_at INTEGER);
    INSERT INTO actors VALUES
      ('customer-1','customer','Customer',NULL,NULL,13.01,80.22),
      ('restaurant-1','restaurant','Kitchen',NULL,NULL,13.00,80.22),
      ('rider-1','rider','Rider',NULL,NULL,13.00,80.22);
    INSERT INTO riders VALUES(42,'rider-1',2,13.00,80.22,1700000000000);
    INSERT INTO orders VALUES(
      'order-1','customer-1','restaurant-1','rider-1','READY','PAID',249,
      '[{"name":"Rice","quantity":1,"price":249}]',13.00,80.22,13.01,80.22,
      1700000000000,1700000001000,1700000000500,NULL,NULL,NULL,'key-1','hash-1'
    );
    INSERT INTO offers VALUES('offer-1','order-1','rider-1','PENDING',1700000001000,1700000031000);
    INSERT INTO jobs VALUES('order-1',1700000001000,2,1700000000000);
    INSERT INTO payment_events VALUES('event-1','order-1',249,1700000001000);
    INSERT INTO order_events VALUES(99,'order-1','READY',1700000001000);
  `);
  source.close();

  const engine=new PGlite();
  const target=await openDb(undefined,{pool:createPglitePool(engine)});
  t.after(()=>target.close());
  const counts=await migrateSqliteFile(sourcePath,target);
  assert.deepEqual(counts,{actors:3,riders:1,orders:1,offers:1,jobs:1,payment_events:1,order_events:1});
  assert.deepEqual((await target.get('SELECT items FROM orders WHERE id=$1','order-1')).items,
    [{name:'Rice',quantity:1,price:249}]);
  assert.equal((await target.get('SELECT rid FROM riders WHERE id=$1','rider-1')).rid,42);
  assert.equal((await target.get('SELECT seq FROM order_events WHERE order_id=$1','order-1')).seq,99);
  await assert.rejects(migrateSqliteFile(sourcePath,target),/Target PostgreSQL tables are not empty/);

  const sourceCheck=new DatabaseSync(sourcePath,{readOnly:true});
  assert.equal(sourceCheck.prepare('SELECT COUNT(*) n FROM orders').get().n,1);
  sourceCheck.close();
});
