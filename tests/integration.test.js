import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createSystem} from '../server/app.js';
import {configFromEnv} from '../server/config.js';
import {signature} from '../server/payments.js';
import {randomUUID} from 'node:crypto';

const wait=ms=>new Promise(r=>setTimeout(r,ms));
const center={lat:13.0067,lng:80.2206};
const secret='whsec_aiopen_r2_test';
async function fixture(t,overrides={}){
  const system=createSystem({...configFromEnv({}),dbPath:':memory:',jwtSecret:'testing-secret-at-least-32-characters-long',webhookSecret:secret,evalEnabled:true,mockPayments:true,workerIntervalMs:20,...overrides});
  const server=system.app.listen(0,'127.0.0.1');
  await new Promise(r=>server.on('listening',r));
  const base='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{system.dispatch.stop();system.tracking.close();server.closeAllConnections();await new Promise(r=>server.close(r));system.close();});
  async function req(path,{method='GET',token,body,headers={},raw}={}){
    const res=await fetch(base+path,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body!==undefined||raw!==undefined?{'Content-Type':'application/json'}:{}),...headers},...(raw!==undefined?{body:raw}:body!==undefined?{body:JSON.stringify(body)}:{})});
    return {status:res.status,data:await res.json()};
  }
  async function actors(riders=2,capacity=2,customers=2){
    const r=await req('/api/eval/actors',{method:'POST',body:{riders,restaurants:1,customers,near:center,rider_capacity:capacity}});
    assert.equal(r.status,200);return r.data;
  }
  async function create(a,key=randomUUID(),overrides={}){
    const r=await req('/api/orders',{method:'POST',token:a.customers[0].token,headers:{'Idempotency-Key':key},body:{restaurant_id:a.restaurants[0].id,total:249,items:[{name:'Rice',quantity:1,price:249}],pickup:center,dropoff:{lat:13.03,lng:80.24},...overrides}});
    assert.ok([200,201].includes(r.status),JSON.stringify(r));return r.data;
  }
  function payment(order,eventId=randomUUID(),amount=order.total,timestamp,wrongSecret=secret){
    const raw=JSON.stringify({id:eventId,type:'payment.succeeded',data:{order_id:order.id,amount}});
    return req('/api/payments/webhook',{method:'POST',raw,headers:{'X-Signature':signature(wrongSecret,raw,timestamp)}});
  }
  function status(order,actor,value){return req('/api/orders/'+order.id+'/status',{method:'POST',token:actor.token,body:{status:value}})}
  function offers(rider){return req('/api/riders/'+rider.id+'/offers',{token:rider.token});}
  function accept(rider,offer){return req('/api/riders/'+rider.id+'/offers/'+offer.offer_id+'/accept',{method:'POST',token:rider.token,body:{}});}
  function loc(rider,point){return req('/api/riders/'+rider.id+'/location',{method:'POST',token:rider.token,body:point});}
  async function ready(a,order){
    assert.equal((await payment(order)).status,200);
    assert.equal((await status(order,a.restaurants[0],'ACCEPTED')).status,200);
    assert.equal((await status(order,a.restaurants[0],'READY')).status,200);
  }
  async function until(fn,ms=5000){const end=Date.now()+ms;while(Date.now()<end){const val=await fn();if(val)return val;await wait(20);}throw Error('Timed out waiting for expected result');}
  return {system,base,req,actors,create,payment,status,offers,accept,loc,ready,until};
}
test('exact actor hook, JWT isolation, request validation, idempotent creation and legal transitions',async t=>{
  const f=await fixture(t);const a=await f.actors();
  assert.equal(a.riders[0].capacity,2);assert.ok(a.riders[0].token);
  assert.equal((await f.req('/api/orders')).status,401);
  assert.equal((await f.req('/api/orders',{method:'POST',token:a.riders[0].token,body:{}})).status,403);
  const key=randomUUID();
  const same=await Promise.all(Array.from({length:20},()=>f.create(a,key)));
  assert.equal(new Set(same.map(o=>o.id)).size,1);
  assert.equal(f.system.db.get('SELECT COUNT(*) n FROM orders').n,1);
  const order=same[0];
  assert.equal(order.status,'PLACED');assert.equal(order.total,249);
  assert.equal((await f.req('/api/orders',{method:'POST',token:a.customers[0].token,headers:{'Idempotency-Key':key},body:{restaurant_id:a.restaurants[0].id,total:2}})).status,409);
  assert.equal((await f.req('/api/orders/'+order.id,{token:a.customers[1].token})).status,403);
  assert.equal((await f.loc(a.riders[0],{lat:91,lng:0})).status,400);
  assert.equal((await f.req('/api/riders/'+a.riders[1].id+'/location',{method:'POST',token:a.riders[0].token,body:center})).status,403);
  assert.equal((await f.status(order,a.restaurants[0],'READY')).status,409);
  assert.equal((await f.status(order,a.restaurants[0],'ACCEPTED')).data.error.code,'PAYMENT_REQUIRED');
  assert.equal((await f.status(order,a.customers[0],'ACCEPTED')).status,403);
  assert.equal((await f.status(order,a.customers[0],'CANCELLED')).status,200);
  assert.equal((await f.status(order,a.restaurants[0],'ACCEPTED')).status,409);
});
test('CORS allows configured frontend origins and answers preflight requests',async t=>{
  const allowedOrigin='https://tomato.example';
  const f=await fixture(t,{corsOrigins:[allowedOrigin]});
  const preflight=await fetch(f.base+'/api/auth/login',{
    method:'OPTIONS',
    headers:{
      Origin:allowedOrigin,
      'Access-Control-Request-Method':'POST',
      'Access-Control-Request-Headers':'authorization,content-type'
    }
  });
  assert.equal(preflight.status,204);
  assert.equal(preflight.headers.get('access-control-allow-origin'),allowedOrigin);
  assert.match(preflight.headers.get('access-control-allow-headers'),/Authorization/i);
  const rejected=await fetch(f.base+'/api/auth/login',{
    method:'OPTIONS',
    headers:{Origin:'https://untrusted.example','Access-Control-Request-Method':'POST'}
  });
  assert.equal(rejected.status,403);
  assert.equal(rejected.headers.get('access-control-allow-origin'),null);
  const request=await fetch(f.base+'/api/auth/login',{
    method:'POST',
    headers:{Origin:allowedOrigin,'Content-Type':'application/json'},
    body:JSON.stringify({email:'missing@example.com',password:'incorrect-password'})
  });
  assert.equal(request.headers.get('access-control-allow-origin'),allowedOrigin);
});
test('raw HMAC signature, timestamp, amount and replay rejection',async t=>{
  const f=await fixture(t);const a=await f.actors();const order=await f.create(a);
  assert.equal((await f.payment(order,randomUUID(),249,undefined,'forged')).status,401);
  assert.equal((await f.payment(order,randomUUID(),249,Math.floor(Date.now()/1000)-301)).status,401);
  assert.equal((await f.payment(order,randomUUID(),248)).status,422);
  const event=randomUUID();assert.equal((await f.payment(order,event)).status,200);
  assert.equal((await f.payment(order,event)).data.error.code,'REPLAYED_EVENT');
  assert.equal((await f.payment(order)).status,409);
  assert.equal(f.system.db.get('SELECT COUNT(*) n FROM payment_events').n,1);
  assert.equal((await f.req('/api/orders/'+order.id,{token:a.customers[0].token})).data.payment_status,'PAID');
});
test('READY transaction enqueues only; nearest rider, parallel accept, capacity release and cancellation',async t=>{
  const f=await fixture(t);const a=await f.actors(1,1);const rider=a.riders[0];
  f.system.dispatch.stop();
  const [o1,o2]=await Promise.all([f.create(a),f.create(a)]);
  await Promise.all([f.ready(a,o1),f.ready(a,o2)]);
  assert.equal(f.system.db.get('SELECT COUNT(*) n FROM jobs').n,2);
  assert.equal(f.system.db.get('SELECT COUNT(*) n FROM offers').n,0);
  f.system.dispatch.start();
  const offer=await f.until(async()=> (await f.offers(rider)).data.offers[0]);
  assert.equal((await f.offers(rider)).data.offers.length,1);
  const accepts=await Promise.all(Array.from({length:20},()=>f.accept(rider,offer)));
  assert.ok(accepts.every(r=>r.status===200));
  assert.equal(f.system.db.get("SELECT COUNT(*) n FROM offers WHERE status='ACCEPTED'").n,1);
  assert.equal(f.system.db.get("SELECT COUNT(*) n FROM orders WHERE rider_id=?",rider.id).n,1);
  const first={id:offer.order_id};
  assert.equal((await f.status(first,rider,'DELIVERED')).status,409);
  assert.equal((await f.status(first,rider,'PICKED_UP')).status,200);
  assert.equal((await f.status(first,a.customers[0],'CANCELLED')).status,409);
  assert.equal((await f.status(first,rider,'DELIVERED')).status,200);
  const second=await f.until(async()=> (await f.offers(rider)).data.offers[0]);
  assert.notEqual(second.order_id,first.id);
  await f.status({id:second.order_id},a.restaurants[0],'CANCELLED');
  assert.equal((await f.accept(rider,second)).status,409);
});
test('offline rider excluded; nearest receives offer; expired offer goes to next closest rider',async t=>{
  const f=await fixture(t,{offerMs:300});const a=await f.actors(3,1);
  const [offline,nearest,next]=a.riders;
  await f.loc(offline,center);await f.loc(nearest,{lat:center.lat+.001,lng:center.lng});await f.loc(next,{lat:center.lat+.002,lng:center.lng});
  f.system.db.run('UPDATE riders SET last_seen=? WHERE id=?',Date.now()-61000,offline.id);
  const order=await f.create(a);await f.ready(a,order);
  const first=await f.until(async()=> (await f.offers(nearest)).data.offers[0]);
  assert.equal((await f.offers(offline)).data.offers.length,0);
  const second=await f.until(async()=> (await f.offers(next)).data.offers[0]);
  assert.equal((await f.accept(nearest,first)).data.error.code,'OFFER_EXPIRED');
  assert.equal((await f.accept(next,second)).status,200);
  const row=(await f.req('/api/orders/'+order.id,{token:a.customers[0].token})).data;
  assert.equal(row.rider_id,next.id);
});
test('SSE initial and changed rider snapshot; grounded support and cross-customer security',async t=>{
  const f=await fixture(t);const a=await f.actors(1);const order=await f.create(a);
  const support=await f.req('/api/support/ask',{method:'POST',token:a.customers[0].token,body:{order_id:order.id,question:'Why is it late?'}});
  assert.equal(support.data.status,'PLACED');assert.equal(support.data.delay_reason,'PAYMENT_PENDING');assert.equal(support.data.tools_used.length,3);
  assert.equal((await f.req('/api/support/ask',{method:'POST',token:a.customers[1].token,body:{order_id:order.id,question:'Where?'}})).status,403);
  await f.ready(a,order);const rider=a.riders[0];
  const offer=await f.until(async()=> (await f.offers(rider)).data.offers[0]);await f.accept(rider,offer);await f.status(order,rider,'PICKED_UP');
  const ctrl=new AbortController();t.after(()=>ctrl.abort());
  const response=await fetch(f.base+'/api/orders/'+order.id+'/track',{headers:{Authorization:'Bearer '+a.customers[0].token},signal:ctrl.signal});
  assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/text\/event-stream/);
  const reader=response.body.getReader(),decoder=new TextDecoder();
  const frame=async()=>{let buffer='';while(!buffer.includes('\n\n')){const {value,done}=await reader.read();if(done)throw Error('SSE ended');buffer+=decoder.decode(value);}return JSON.parse(buffer.split('\n').find(l=>l.startsWith('data: ')).slice(6));};
  const initial=await frame();assert.equal(initial.status,'PICKED_UP');assert.ok(initial.eta_minutes>0);
  await f.loc(rider,{lat:13.0299,lng:80.2399});
  const changed=await frame();assert.equal(changed.rider_location.lat,13.0299);assert.ok(changed.eta_minutes<initial.eta_minutes);
  ctrl.abort();
});
test('100 riders, 300 ready orders: no overbooking or double assignment',async t=>{
  const f=await fixture(t,{workerIntervalMs:10});
  const a=await f.actors(100,2,1);
  // Bulk setup uses HTTP and the real payment signature, not direct DB mutations.
  const all=[];
  for(let i=0;i<300;i+=20){const batch=await Promise.all(Array.from({length:20},()=>f.create(a)));all.push(...batch);}
  for(let i=0;i<300;i+=20)await Promise.all(all.slice(i,i+20).map(o=>f.ready(a,o)));
  const accepted=new Map();let maxLoad=0;
  await f.until(async()=>{
    for(let i=0;i<a.riders.length;i+=20){
      await Promise.all(a.riders.slice(i,i+20).map(async rider=>{
        const offers=(await f.offers(rider)).data.offers;assert.ok(offers.length<=2);
        const results=await Promise.all(offers.map(o=>f.accept(rider,o)));
        for(const r of results){assert.equal(r.status,200);assert.ok(!accepted.has(r.data.order_id));accepted.set(r.data.order_id,rider.id);}
        const active=f.system.db.get("SELECT COUNT(*) n FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')",rider.id).n;
        maxLoad=Math.max(maxLoad,active);assert.ok(active<=2);
        for(const r of results){const o={id:r.data.order_id};assert.equal((await f.status(o,rider,'PICKED_UP')).status,200);assert.equal((await f.status(o,rider,'DELIVERED')).status,200);}
      }));
    }
    return accepted.size===300;
  },25000);
  assert.equal(maxLoad,2);assert.equal(f.system.db.get("SELECT COUNT(*) n FROM orders WHERE status='DELIVERED'").n,300);
  assert.equal(f.system.db.get("SELECT COUNT(*) n FROM offers WHERE status='ACCEPTED'").n,300);
});
