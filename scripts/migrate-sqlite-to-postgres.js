import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../server/db.js';

const tableNames=['actors','riders','orders','offers','jobs','payment_events','order_events'];

export async function migrateSqliteFile(sourcePath,targetDb){
  const source=new DatabaseSync(sourcePath,{readOnly:true});
  let readTransaction=false;
  try{
    source.exec('PRAGMA query_only=ON; BEGIN');
    readTransaction=true;
    const data=Object.fromEntries(tableNames.map(name=>[
      name,source.prepare(`SELECT * FROM ${name}`).all()
    ]));
    const targetCounts={};
    for(const table of tableNames){
      targetCounts[table]=(await targetDb.get(`SELECT COUNT(*) n FROM ${table}`)).n;
    }
    if(Object.values(targetCounts).some(count=>count!==0)){
      throw new Error('Target PostgreSQL tables are not empty; refusing to import');
    }
    await targetDb.tx(async()=>{
      for(const row of data.actors){
        await targetDb.run(
          'INSERT INTO actors(id,role,name,email,password_hash,lat,lng) VALUES($1,$2,$3,$4,$5,$6,$7)',
          row.id,row.role,row.name,row.email,row.password_hash,row.lat,row.lng
        );
      }
      for(const row of data.riders){
        await targetDb.run(
          'INSERT INTO riders(rid,id,capacity,lat,lng,last_seen) VALUES($1,$2,$3,$4,$5,$6)',
          row.rid,row.id,row.capacity,row.lat,row.lng,row.last_seen
        );
      }
      for(const row of data.orders){
        await targetDb.run(
          `INSERT INTO orders(id,customer_id,restaurant_id,rider_id,status,payment_status,total_cents,items,
            pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,created_at,updated_at,ready_at,assigned_at,
            picked_up_at,delivered_at,idempotency_key,request_hash)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
          row.id,row.customer_id,row.restaurant_id,row.rider_id,row.status,row.payment_status,row.total_cents,
          row.items,row.pickup_lat,row.pickup_lng,row.dropoff_lat,row.dropoff_lng,row.created_at,row.updated_at,
          row.ready_at,row.assigned_at,row.picked_up_at,row.delivered_at,row.idempotency_key,row.request_hash
        );
      }
      for(const row of data.offers){
        await targetDb.run(
          'INSERT INTO offers(id,order_id,rider_id,status,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6)',
          row.id,row.order_id,row.rider_id,row.status,row.created_at,row.expires_at
        );
      }
      for(const row of data.jobs){
        await targetDb.run(
          'INSERT INTO jobs(order_id,run_at,attempts,round_started_at) VALUES($1,$2,$3,$4)',
          row.order_id,row.run_at,row.attempts,row.round_started_at
        );
      }
      for(const row of data.payment_events){
        await targetDb.run(
          'INSERT INTO payment_events(id,order_id,amount_cents,processed_at) VALUES($1,$2,$3,$4)',
          row.id,row.order_id,row.amount_cents,row.processed_at
        );
      }
      for(const row of data.order_events){
        await targetDb.run(
          'INSERT INTO order_events(seq,order_id,event,created_at) VALUES($1,$2,$3,$4)',
          row.seq,row.order_id,row.event,row.created_at
        );
      }
      for(const [table,column] of [['riders','rid'],['order_events','seq']]){
        await targetDb.get(
          `SELECT setval(pg_get_serial_sequence($1,$2),COALESCE(MAX(${column}),1),COUNT(*)>0) FROM ${table}`,
          table,column
        );
      }
    });
    return Object.fromEntries(tableNames.map(name=>[name,data[name].length]));
  }finally{
    if(readTransaction)source.exec('ROLLBACK');
    source.close();
  }
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===resolve(process.argv[1])){
  const sourcePath=process.argv[2];
  if(!sourcePath)throw new Error('Usage: npm run migrate:sqlite -- <path-to-sqlite-file>');
  if(!process.env.DATABASE_URL)throw new Error('Set DATABASE_URL to the PostgreSQL target; it is never read from .env by this command');
  const db=await openDb(process.env.DATABASE_URL);
  try{
    const counts=await migrateSqliteFile(sourcePath,db);
    console.log('SQLite data copied; the source database was left unchanged.',counts);
  }finally{
    await db.close();
  }
}
