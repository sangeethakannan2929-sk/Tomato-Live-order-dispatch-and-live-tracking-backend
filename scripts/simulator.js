import { randomUUID } from 'node:crypto';
import { signature } from '../server/payments.js';
const flag=(name,fallback)=>{const i=process.argv.indexOf('--'+name);return i>=0?process.argv[i+1]:fallback};
const base=String(flag('base',process.env.BASE_URL||'http://localhost:3000')).replace(/\/$/,'');
const count=Number(flag('orders',200)),riderCount=Number(flag('riders',100));
const secret=process.env.WEBHOOK_SECRET;
const deliveryMs=Number(flag('delivery-ms',900));
if(!Number.isFinite(deliveryMs)||deliveryMs<0||deliveryMs>5000)throw Error('Use --delivery-ms between 0 and 5000');
if(!Number.isInteger(count)||count<1||count>1000||!Number.isInteger(riderCount)||riderCount<1||riderCount>1000)throw Error('Use 1–1000 orders and riders');
if(!secret)throw Error('Set WEBHOOK_SECRET in .env (matching server)');
const near={lat:Number(flag('lat',12.99)),lng:Number(flag('lng',80.18))};
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function request(path,{token,method='GET',body,raw,headers={}}={}){
  const response=await fetch(base+path,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body!==undefined||raw!==undefined?{'Content-Type':'application/json'}:{}),...headers},...(raw!==undefined?{body:raw}:body!==undefined?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(15000)});
  const result=await response.json();
  if(!response.ok){const e=new Error(path+': '+(result.error?.message||response.status));e.status=response.status;throw e;}
  return result;
}
async function pool(items,parallel,fn){
  let cursor=0;const results=new Array(items.length);
  await Promise.all(Array.from({length:Math.min(parallel,items.length)},async()=>{while(cursor<items.length){const i=cursor++;results[i]=await fn(items[i],i);}}));
  return results;
}
async function main(){
  console.log(`Creating ${riderCount} riders and ${count} orders at ${base}`);
  const start=Date.now();
  const actors=await request('/api/eval/actors',{method:'POST',body:{riders:riderCount,restaurants:1,customers:Math.min(count,100),near,rider_capacity:2}});
  const riders=actors.riders,restaurant=actors.restaurants[0];
  const points=new Map(riders.map((r,i)=>[r.id,{lat:near.lat+(i%10)*.00015,lng:near.lng+Math.floor(i/10)*.00015}]));
  const assigned=new Map(),delivered=new Set(),ordersById=new Map();
  let maxLoad=0,pings=0,lastError,stopped=false;
  async function pingAll(){
    await pool(riders,25,async r=>{
      const previous=points.get(r.id);
      const point={lat:previous.lat+(Math.random()-.5)*.00012,lng:previous.lng+(Math.random()-.5)*.00012};
      points.set(r.id,point);
      await request('/api/riders/'+r.id+'/location',{token:r.token,method:'POST',body:point});pings++;
    });
  }
  await pingAll();
  let pingTask=null;
  const timer=setInterval(()=>{if(!stopped&&!pingTask)pingTask=pingAll().catch(e=>{lastError=e}).finally(()=>{pingTask=null});},5000);
  try{
    const created=await pool(Array.from({length:count},(_,i)=>i),25,async i=>{
      const customer=actors.customers[i%actors.customers.length];
      const order=await request('/api/orders',{token:customer.token,method:'POST',headers:{'Idempotency-Key':randomUUID()},body:{restaurant_id:restaurant.id,total:189,items:[{name:'Rice bowl',quantity:1,price:189}],pickup:near,dropoff:{lat:near.lat+.01+(i%5)*.001,lng:near.lng+.01}}});
      ordersById.set(order.id,customer);
      const raw=JSON.stringify({id:randomUUID(),type:'payment.succeeded',data:{order_id:order.id,amount:order.total}});
      await request('/api/payments/webhook',{method:'POST',raw,headers:{'X-Signature':signature(secret,raw)}});
      for(const status of ['ACCEPTED','READY'])await request('/api/orders/'+order.id+'/status',{token:restaurant.token,method:'POST',body:{status}});
      return order;
    });
    console.log('All '+created.length+' orders paid and marked READY; polling offers.');
    const deadline=Date.now()+110000;
    while(delivered.size<count&&Date.now()<deadline){
      if(lastError)throw lastError;
      await pool(riders,25,async rider=>{
        const {offers}=await request('/api/riders/'+rider.id+'/offers',{token:rider.token});
        const ownOffers=offers.filter(o=>ordersById.has(o.order_id));
        const accepted=[];
        for(const offer of ownOffers){
          try{
            const result=await request('/api/riders/'+rider.id+'/offers/'+offer.offer_id+'/accept',{token:rider.token,method:'POST',body:{}});
            const previous=assigned.get(result.order_id);
            if(previous&&previous!==rider.id)throw Error('DOUBLE ASSIGNMENT '+result.order_id);
            assigned.set(result.order_id,rider.id);accepted.push(result.order_id);
          }catch(e){if(e.status!==409)throw e;}
        }
        if(!accepted.length)return;
        const list=await request('/api/orders',{token:rider.token});
        const active=list.orders.filter(o=>['READY','PICKED_UP'].includes(o.status)).length;
        maxLoad=Math.max(maxLoad,active);
        if(active>rider.capacity)throw Error('CAPACITY EXCEEDED '+rider.id);
        for(const id of accepted){
          await request('/api/orders/'+id+'/status',{token:rider.token,method:'POST',body:{status:'PICKED_UP'}});
          await pause(deliveryMs);
          await request('/api/orders/'+id+'/status',{token:rider.token,method:'POST',body:{status:'DELIVERED'}});
          delivered.add(id);
        }
      });
      console.log('Assigned '+assigned.size+'/'+count+' | Delivered '+delivered.size+'/'+count);
      if(delivered.size<count)await pause(500);
    }
    // Force a final moving ping, even if the complete simulation took under 5s.
    await pingAll();
    if(delivered.size!==count)throw Error('Timed out. Delivered '+delivered.size+'/'+count+'. Use a fresh isolated server database and ensure no other riders compete.');
    await pool(created,25,async order=>{
      const final=await request('/api/orders/'+order.id,{token:ordersById.get(order.id).token});
      if(final.status!=='DELIVERED'||final.rider_id!==assigned.get(order.id))throw Error('Final assignment/status mismatch');
    });
    console.log(JSON.stringify({orders:count,riders:riderCount,assigned:assigned.size,delivered:delivered.size,max_concurrent_orders_per_rider:maxLoad,location_pings:pings,elapsed_seconds:Number(((Date.now()-start)/1000).toFixed(2)),double_assignments:0,capacity_violations:0},null,2));
  }finally{stopped=true;clearInterval(timer);if(pingTask)await pingTask;}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
