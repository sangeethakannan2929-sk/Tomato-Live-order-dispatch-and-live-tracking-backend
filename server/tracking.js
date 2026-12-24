import { distanceKm } from './geo.js';
import { orderJson } from './orders.js';

// Road distance is approximated by 1.25 x air distance, at 22 km/h.
// Never report a fresh ETA for a rider with a stale ping.
export async function trackingSnapshot(db,row,config,now=Date.now()){
  const order=orderJson(row);
  const rider=row.rider_id?await db.get('SELECT id,lat,lng,last_seen FROM riders WHERE id=$1',row.rider_id):null;
  const online=!!rider&&rider.last_seen!=null&&rider.last_seen>now-config.offlineMs;
  const location=rider?.lat!=null?{lat:rider.lat,lng:rider.lng,last_seen:new Date(rider.last_seen).toISOString(),online}:null;
  let eta=null;
  if(row.status==='DELIVERED')eta=0;
  else if(online&&['READY','PICKED_UP'].includes(row.status)){
    const km=row.status==='READY'?distanceKm(rider,order.pickup)+distanceKm(order.pickup,order.dropoff):distanceKm(rider,order.dropoff);
    eta=Math.max(1,Math.ceil(km*1.25/22*60+(row.status==='READY'?2:0)));
  }
  return {
    type:'tracking',order_id:row.id,id:row.id,status:row.status,payment_status:row.payment_status,
    rider_id:row.rider_id,rider_location:location,location,eta_minutes:eta,eta_seconds:eta===null?null:eta*60,
    pickup:order.pickup,dropoff:order.dropoff,updated_at:order.updated_at
  };
}
export function createTracking(db,config,orders){
  const channels=new Map();
  const write=(res,snap)=>res.write('data: '+JSON.stringify({...snap,server_time:new Date().toISOString()})+'\n\n');
  async function subscribe(req,res){
    const row=await orders.get(req.params.id);
    await orders.visible(req.actor,row);
    // Offer-only visibility is not sufficient for a long-lived subscription.
    if(req.actor.role==='rider'&&req.actor.id!==row.rider_id){res.status(403).json({error:{code:'FORBIDDEN',message:'Only the assigned rider can track this order'}});return;}
    const id=row.id,snap=await trackingSnapshot(db,row,config);
    res.status(200).set({'Content-Type':'text/event-stream','Cache-Control':'no-cache, no-transform','Connection':'keep-alive','X-Accel-Buffering':'no'});
    res.flushHeaders();
    let channel=channels.get(id);
    if(!channel){channel={clients:new Set(),last:JSON.stringify(snap)};channels.set(id,channel);}
    channel.clients.add(res);
    write(res,snap);
    const expiry=setTimeout(()=>res.end(),Math.max(0,req.authExpiresAt-Date.now()));expiry.unref();
    const close=()=>{clearTimeout(expiry);channel.clients.delete(res);if(!channel.clients.size)channels.delete(id);};
    res.on('close',close);
  }
  let lastBeat=Date.now();
  let refreshing=false;
  const timer=setInterval(async()=>{
    if(refreshing)return;
    refreshing=true;
    const heartbeat=Date.now()-lastBeat>=15000;
    if(heartbeat)lastBeat=Date.now();
    try{
      for(const [id,channel] of channels){
        try{
        const row=await orders.get(id);
        const snap=await trackingSnapshot(db,row,config);
        const encoded=JSON.stringify(snap);
        const changed=encoded!==channel.last;
        if(changed)channel.last=encoded;
        for(const client of channel.clients){
          if(client.writableEnded||client.writableLength>65536){client.end();continue;}
          if(changed)write(client,snap);
          else if(heartbeat)client.write(': heartbeat\n\n');
        }
        }catch(e){
          console.error('Tracking stream refresh failed',e.message);
          for(const client of channel.clients)client.end();
          channels.delete(id);
        }
      }
    }finally{
      refreshing=false;
    }
  },500);
  timer.unref();
  return {subscribe,snapshot:row=>trackingSnapshot(db,row,config),close(){clearInterval(timer);for(const c of channels.values())for(const res of c.clients)res.end();channels.clear();}};
}
