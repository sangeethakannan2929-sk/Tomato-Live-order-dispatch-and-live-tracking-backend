import { randomUUID } from 'node:crypto';
import { nearbyRiders,riderLoad } from './geo.js';
import { fail } from './http.js';
import { audit } from './db.js';
import { orderJson } from './orders.js';

export function createDispatch(db,config,auth,orders){
  const offerJson=row=>({offer_id:row.id,order_id:row.order_id,expires_at:new Date(row.expires_at).toISOString()});
  function processJob(orderId){
    return db.tx(()=>{
      const now=Date.now();
      const job=db.get('SELECT * FROM jobs WHERE order_id=?',orderId);
      if(!job||job.run_at>now)return;
      const order=db.get('SELECT * FROM orders WHERE id=?',orderId);
      if(!order||order.status!=='READY'||order.rider_id){db.run('DELETE FROM jobs WHERE order_id=?',orderId);return;}
      const pending=db.get("SELECT * FROM offers WHERE order_id=? AND status='PENDING'",orderId);
      if(pending){
        if(pending.expires_at>now){db.run('UPDATE jobs SET run_at=? WHERE order_id=?',pending.expires_at,orderId);return;}
        db.run("UPDATE offers SET status='EXPIRED' WHERE id=?",pending.id);
        audit(db,orderId,'OFFER_EXPIRED',now);
      }
      const point={lat:order.pickup_lat,lng:order.pickup_lng};
      const attempted=new Set(db.all('SELECT rider_id FROM offers WHERE order_id=? AND created_at>=?',orderId,job.round_started_at).map(r=>r.rider_id));
      const eligible=nearbyRiders(db,point,config.radiusKm,now,config.offlineMs).filter(r=>riderLoad(db,r.id,now).total<r.capacity);
      const rider=eligible.find(r=>!attempted.has(r.id));
      if(!rider){
        // If the current round exhausted all available riders, pause before
        // retrying them. Unattempted riders are preferred on every round.
        if(eligible.length&&attempted.size){
          db.run('UPDATE jobs SET run_at=?,round_started_at=?,attempts=attempts+1 WHERE order_id=?',now+1000,now+1,orderId);
        }else db.run('UPDATE jobs SET run_at=?,attempts=attempts+1 WHERE order_id=?',now+1000,orderId);
        return;
      }
      const id=randomUUID(),expires=now+config.offerMs;
      db.run("INSERT INTO offers(id,order_id,rider_id,status,created_at,expires_at) VALUES(?,?,?,'PENDING',?,?)",id,orderId,rider.id,now,expires);
      db.run('UPDATE jobs SET run_at=?,attempts=attempts+1 WHERE order_id=?',expires,orderId);
      audit(db,orderId,'OFFER_CREATED',now);
    });
  }
  function tick(){
    const due=db.all('SELECT order_id FROM jobs WHERE run_at<=? ORDER BY run_at,order_id LIMIT 100',Date.now());
    for(const job of due){
      try{processJob(job.order_id);}catch(e){
        console.error('Dispatch retry',job.order_id,e.message);
        try{db.run('UPDATE jobs SET run_at=? WHERE order_id=? AND run_at<=?',Date.now()+1000,job.order_id,Date.now());}catch{}
      }
    }
  }
  let timer=null;
  function start(){if(!timer){timer=setInterval(tick,config.workerIntervalMs);timer.unref();}}
  function stop(){if(timer)clearInterval(timer);timer=null;}
  function offers(actor,riderId){
    auth.ownRider(actor,riderId);
    if(!db.get('SELECT id FROM riders WHERE id=?',riderId))fail(404,'RIDER_NOT_FOUND','Rider not found');
    return db.all("SELECT * FROM offers WHERE rider_id=? AND status='PENDING' AND expires_at>? ORDER BY created_at",riderId,Date.now()).map(offerJson);
  }
  function accept(actor,riderId,offerId){
    auth.ownRider(actor,riderId);
    return db.tx(()=>{
      const now=Date.now();
      const offer=db.get('SELECT * FROM offers WHERE id=? AND rider_id=?',offerId,riderId);
      if(!offer)fail(404,'OFFER_NOT_FOUND','Offer not found');
      const order=orders.get(offer.order_id);
      if(offer.status==='ACCEPTED'&&order.rider_id===riderId)return {offer_id:offer.id,order_id:order.id,order:orderJson(order),accepted:true};
      if(offer.status==='EXPIRED'||offer.expires_at<=now)fail(409,'OFFER_EXPIRED','This offer has expired');
      if(offer.status!=='PENDING'||order.status!=='READY'||order.rider_id)fail(409,'OFFER_UNAVAILABLE','Order is no longer available');
      const rider=db.get('SELECT * FROM riders WHERE id=?',riderId);
      if(!rider||rider.last_seen==null||rider.last_seen<=now-config.offlineMs)fail(409,'RIDER_OFFLINE','Send a fresh location before accepting');
      // The current offer already reserved a slot. Revalidate everything in the
      // same transaction, including the rider's other reserved slots.
      if(riderLoad(db,riderId,now).total>rider.capacity)fail(409,'RIDER_CAPACITY','Rider is at capacity');
      const changed=db.run("UPDATE orders SET rider_id=?,assigned_at=?,updated_at=? WHERE id=? AND rider_id IS NULL AND status='READY'",riderId,now,now,order.id);
      if(changed.changes!==1)fail(409,'ORDER_ALREADY_ASSIGNED','Order already assigned');
      db.run("UPDATE offers SET status='ACCEPTED' WHERE id=? AND status='PENDING'",offer.id);
      db.run('DELETE FROM jobs WHERE order_id=?',order.id);
      audit(db,order.id,'RIDER_ASSIGNED',now);
      return {offer_id:offer.id,order_id:order.id,order:orderJson(orders.get(order.id)),accepted:true};
    });
  }
  return {start,stop,tick,processJob,offers,accept};
}
