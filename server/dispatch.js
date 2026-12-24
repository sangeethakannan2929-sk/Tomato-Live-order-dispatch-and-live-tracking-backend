import { randomUUID } from 'node:crypto';
import { nearbyRiders,riderLoad } from './geo.js';
import { fail } from './http.js';
import { audit } from './db.js';
import { orderJson } from './orders.js';

export function createDispatch(db,config,auth,orders){
  const offerJson=row=>({offer_id:row.id,order_id:row.order_id,expires_at:new Date(row.expires_at).toISOString()});
  let timer=null,started=false,running=false;

  function schedule(delay){
    if(!started)return;
    if(timer)clearTimeout(timer);
    timer=setTimeout(()=>{timer=null;void tick();},Math.max(0,delay));
    timer.unref();
  }

  async function scheduleNext(){
    if(!started)return;
    const next=await db.get('SELECT MIN(run_at) run_at FROM jobs');
    if(next?.run_at!=null)schedule(next.run_at-Date.now());
  }

  async function processJob(orderId){
    return db.tx(async()=>{
      const now=Date.now();
      const observed=await db.get('SELECT * FROM jobs WHERE order_id=$1',orderId);
      if(!observed||observed.run_at>now)return;
      const order=await db.get('SELECT * FROM orders WHERE id=$1 FOR UPDATE',orderId);
      const job=await db.get('SELECT * FROM jobs WHERE order_id=$1 FOR UPDATE',orderId);
      if(!job||job.run_at>now)return;
      if(!order||order.status!=='READY'||order.rider_id){
        await db.run('DELETE FROM jobs WHERE order_id=$1',orderId);
        return;
      }
      const pending=await db.get("SELECT * FROM offers WHERE order_id=$1 AND status='PENDING' FOR UPDATE",orderId);
      if(pending){
        if(pending.expires_at>now){
          await db.run('UPDATE jobs SET run_at=$1 WHERE order_id=$2',pending.expires_at,orderId);
          return;
        }
        await db.run("UPDATE offers SET status='EXPIRED' WHERE id=$1",pending.id);
        await audit(db,orderId,'OFFER_EXPIRED',now);
      }
      const point={lat:order.pickup_lat,lng:order.pickup_lng};
      const attempted=new Set((await db.all(
        'SELECT rider_id FROM offers WHERE order_id=$1 AND created_at>=$2',
        orderId,job.round_started_at
      )).map(r=>r.rider_id));
      const candidates=await nearbyRiders(db,point,config.radiusKm,now,config.offlineMs);
      const eligible=[];
      for(const candidate of candidates){
        if(candidate.last_seen==null||candidate.last_seen<=now-config.offlineMs)continue;
        if((await riderLoad(db,candidate.id,now)).total>=candidate.capacity)continue;
        eligible.push(candidate);
      }
      const selected=eligible.find(candidate=>!attempted.has(candidate.id));
      if(!selected){
        if(eligible.length&&attempted.size){
          await db.run(
            'UPDATE jobs SET run_at=$1,round_started_at=$2,attempts=attempts+1 WHERE order_id=$3',
            now+1000,now+1,orderId
          );
        }else{
          await db.run(
            'UPDATE jobs SET run_at=$1,attempts=attempts+1 WHERE order_id=$2',
            now+1000,orderId
          );
        }
        return;
      }
      const rider=await db.get('SELECT * FROM riders WHERE id=$1 FOR UPDATE',selected.id);
      if(!rider||rider.last_seen==null||rider.last_seen<=now-config.offlineMs||
          (await riderLoad(db,rider.id,now)).total>=rider.capacity){
        await db.run('UPDATE jobs SET run_at=$1,attempts=attempts+1 WHERE order_id=$2',now+1000,orderId);
        return;
      }
      const id=randomUUID(),expires=now+config.offerMs;
      await db.run(
        "INSERT INTO offers(id,order_id,rider_id,status,created_at,expires_at) VALUES($1,$2,$3,'PENDING',$4,$5)",
        id,orderId,rider.id,now,expires
      );
      await db.run('UPDATE jobs SET run_at=$1,attempts=attempts+1 WHERE order_id=$2',expires,orderId);
      await audit(db,orderId,'OFFER_CREATED',now);
    });
  }

  async function tick(){
    if(!started||running)return;
    running=true;
    try{
      const due=await db.all(
        'SELECT order_id FROM jobs WHERE run_at<=$1 ORDER BY run_at,order_id LIMIT 100',
        Date.now()
      );
      for(const job of due){
        try{
          await processJob(job.order_id);
        }catch(error){
          console.error('Dispatch retry',job.order_id,error.message);
          try{
            await db.run(
              'UPDATE jobs SET run_at=$1 WHERE order_id=$2 AND run_at<=$3',
              Date.now()+1000,job.order_id,Date.now()
            );
          }catch(retryError){
            console.error('Dispatch reschedule failed',job.order_id,retryError.message);
          }
        }
      }
    }catch(error){
      console.error('Dispatch queue poll failed',error.message);
    }finally{
      running=false;
      try{
        await scheduleNext();
      }catch(error){
        console.error('Dispatch scheduling failed',error.message);
        if(started)schedule(1000);
      }
    }
  }

  function start(){
    if(started)return;
    started=true;
    void tick();
  }
  function wake(){schedule(0);}
  function stop(){
    started=false;
    if(timer)clearTimeout(timer);
    timer=null;
  }
  async function offers(actor,riderId){
    auth.ownRider(actor,riderId);
    if(!await db.get('SELECT id FROM riders WHERE id=$1',riderId))fail(404,'RIDER_NOT_FOUND','Rider not found');
    return (await db.all(
      "SELECT * FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at>$2 ORDER BY created_at",
      riderId,Date.now()
    )).map(offerJson);
  }
  async function accept(actor,riderId,offerId){
    auth.ownRider(actor,riderId);
    return db.tx(async()=>{
      const initial=await db.get('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2',offerId,riderId);
      if(!initial)fail(404,'OFFER_NOT_FOUND','Offer not found');
      const order=await orders.get(initial.order_id,true);
      const offer=await db.get('SELECT * FROM offers WHERE id=$1 AND rider_id=$2 FOR UPDATE',offerId,riderId);
      if(!offer)fail(404,'OFFER_NOT_FOUND','Offer not found');
      if(offer.status==='ACCEPTED'&&order.rider_id===riderId)return {offer_id:offer.id,order_id:order.id,order:orderJson(order),accepted:true};
      const now=Date.now();
      if(offer.status==='EXPIRED'||offer.expires_at<=now)fail(409,'OFFER_EXPIRED','This offer has expired');
      if(offer.status!=='PENDING'||order.status!=='READY'||order.rider_id)fail(409,'OFFER_UNAVAILABLE','Order is no longer available');
      const rider=await db.get('SELECT * FROM riders WHERE id=$1 FOR UPDATE',riderId);
      if(!rider||rider.last_seen==null||rider.last_seen<=now-config.offlineMs)fail(409,'RIDER_OFFLINE','Send a fresh location before accepting');
      if((await riderLoad(db,riderId,now)).total>rider.capacity)fail(409,'RIDER_CAPACITY','Rider is at capacity');
      const changed=await db.run(
        "UPDATE orders SET rider_id=$1,assigned_at=$2,updated_at=$3 WHERE id=$4 AND rider_id IS NULL AND status='READY'",
        riderId,now,now,order.id
      );
      if(changed.changes!==1)fail(409,'ORDER_ALREADY_ASSIGNED','Order already assigned');
      await db.run("UPDATE offers SET status='ACCEPTED' WHERE id=$1 AND status='PENDING'",offer.id);
      await db.run('DELETE FROM jobs WHERE order_id=$1',order.id);
      await audit(db,order.id,'RIDER_ASSIGNED',now);
      return {offer_id:offer.id,order_id:order.id,order:orderJson(await orders.get(order.id)),accepted:true};
    });
  }
  return {start,stop,wake,tick,processJob,offers,accept};
}
