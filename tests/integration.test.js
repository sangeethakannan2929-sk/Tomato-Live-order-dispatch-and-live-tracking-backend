import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createSystem} from '../server/app.js';
import {configFromEnv} from '../server/config.js';
import {signature} from '../server/payments.js';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {createPglitePool} from './pglite-pool.js';

const wait=ms=>new Promise(r=>setTimeout(r,ms));
const center={lat:13.0067,lng:80.2206};
const secret='test-only-webhook-secret-not-a-credential';
async function fixture(t,overrides={}){
  const database=new PGlite();
  const system=await createSystem({...configFromEnv({}),databaseUrl:undefined,dbOptions:{pool:createPglitePool(database)},jwtSecret:'testing-secret-at-least-32-characters-long',webhookSecret:secret,evalEnabled:true,mockPayments:true,...overrides});
  const server=system.app.listen(0,'127.0.0.1');
  await new Promise(r=>server.on('listening',r));
  const base='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{system.dispatch.stop();system.tracking.close();server.closeAllConnections();await new Promise(r=>server.close(r));await system.close();});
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
  assert.deepEqual((await f.req('/healthz')).data,{ok:true});
  assert.deepEqual((await f.req('/readyz')).data,{ok:true});
  assert.equal(a.riders[0].capacity,2);assert.ok(a.riders[0].token);
  assert.equal((await f.req('/api/orders')).status,401);
  assert.equal((await f.req('/api/orders',{method:'POST',token:a.riders[0].token,body:{}})).status,403);
  const key=randomUUID();
  const same=await Promise.all(Array.from({length:20},()=>f.create(a,key)));
  assert.equal(new Set(same.map(o=>o.id)).size,1);
  assert.equal((await f.system.db.get('SELECT COUNT(*) n FROM orders')).n,1);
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
  assert.equal((await f.system.db.get('SELECT COUNT(*) n FROM payment_events')).n,1);
  assert.equal((await f.req('/api/orders/'+order.id,{token:a.customers[0].token})).data.payment_status,'PAID');
  const mockOrder=await f.create(a);
  const mock=await f.req('/api/orders/'+mockOrder.id+'/mock-pay',{method:'POST',token:a.customers[0].token});
  assert.equal(mock.status,200);
  assert.equal(mock.data.received,true);
  assert.equal(mock.data.order.payment_status,'PAID');
});
test('disabled mock payment returns its API error',async t=>{
  const f=await fixture(t,{mockPayments:false});const a=await f.actors();const order=await f.create(a);
  const response=await f.req('/api/orders/'+order.id+'/mock-pay',{method:'POST',token:a.customers[0].token});
  assert.equal(response.status,404);
  assert.equal(response.data.error.message,'Mock payments disabled');
  assert.equal((await f.req('/api/orders/'+order.id,{token:a.customers[0].token})).data.payment_status,'PENDING');
});
test('production never enables mock payments from an environment override',async t=>{
  const f=await fixture(t,{production:true,mockPayments:true});const a=await f.actors();const order=await f.create(a);
  const response=await f.req('/api/orders/'+order.id+'/mock-pay',{method:'POST',token:a.customers[0].token});
  assert.equal(response.status,404);
  assert.equal(response.data.error.message,'Mock payments disabled');
  assert.equal((await f.req('/api/orders/'+order.id,{token:a.customers[0].token})).data.payment_status,'PENDING');
});
test('production demo endpoint cannot create demo actors in the production database',async t=>{
  const f=await fixture(t,{production:true,demoEnabled:true});
  const response=await f.req('/api/demo/session',{method:'POST',body:{}});
  assert.equal(response.status,404);
  assert.equal(response.data.error.message,'Demo mode is available only through the isolated sandbox');
  assert.equal((await f.system.db.get('SELECT COUNT(*) n FROM actors')).n,0);
});
test('demo sandbox refuses the production database identity',async()=>{
  await assert.rejects(createSystem({
    ...configFromEnv({}),databaseUrl:'postgres://prod@ep-branch.example.com/neondb',
    demoDatabaseUrl:'postgres://demo@ep-branch-pooler.example.com/neondb',
    demoSandboxEnabled:true,
    demoJwtSecret:'isolated-demo-jwt-secret-at-least-32-characters',
    demoWebhookSecret:'isolated-demo-webhook-secret-at-least-32-characters',
    jwtSecret:'production-test-secret-at-least-32-characters',
    webhookSecret:secret
  }),/separate from DATABASE_URL/);
});
test('isolated demo sandbox completes mock payment, dispatch and live tracking without touching production data',async t=>{
  const production=new PGlite(),sandbox=new PGlite();
  const system=await createSystem({
    ...configFromEnv({}),databaseUrl:undefined,
    dbOptions:{pool:createPglitePool(production,{closeOnEnd:false})},
    demoDatabaseUrl:'postgres://sandbox.invalid/tomato_demo',
    demoDbOptions:{pool:createPglitePool(sandbox,{closeOnEnd:false})},
    demoSandboxEnabled:true,
    demoJwtSecret:'isolated-demo-jwt-secret-at-least-32-characters',
    demoWebhookSecret:'isolated-demo-webhook-secret-at-least-32-characters',
    jwtSecret:'production-test-secret-at-least-32-characters',
    webhookSecret:secret,mockPayments:false,demoEnabled:false,evalEnabled:false,offerMs:3000
  });
  const server=system.app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.on('listening',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await system.close();
    await production.close();
    await sandbox.close();
  });
  async function req(path,{method='GET',token,body,headers={}}={}){
    const response=await fetch(base+path,{
      method,
      headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers},
      ...(body!==undefined?{body:JSON.stringify(body)}:{})
    });
    return {status:response.status,data:await response.json()};
  }
  const session=await req('/sandbox/api/demo/session',{method:'POST',body:{}});
  assert.equal(session.status,200);
  assert.equal((await req('/api/demo/session',{method:'POST',body:{}})).status,404);
  assert.equal((await req('/api/orders',{token:session.data.customer.token})).status,401);
  assert.equal((await system.db.get('SELECT COUNT(*) n FROM actors')).n,0);
  const actors=session.data;
  const repeatedSession=await req('/sandbox/api/demo/session',{method:'POST',body:{}});
  assert.deepEqual(
    [repeatedSession.data.customer.id,repeatedSession.data.restaurant.id,repeatedSession.data.rider.id],
    [actors.customer.id,actors.restaurant.id,actors.rider.id]
  );
  assert.equal((await system.demoSandbox.db.get('SELECT COUNT(*) n FROM actors')).n,3);
  const orderResponse=await req('/sandbox/api/orders',{
    method:'POST',token:actors.customer.token,
    headers:{'Idempotency-Key':randomUUID()},
    body:{
      restaurant_id:actors.restaurant.id,items:[{name:'Rice bowl',quantity:1,price:189}],
      total:189,pickup:center,dropoff:{lat:13.0271,lng:80.2384}
    }
  });
  assert.equal(orderResponse.status,201);
  const order=orderResponse.data;
  assert.equal((await req('/sandbox/api/orders/'+order.id+'/mock-pay',{method:'POST',token:actors.customer.token,body:{}})).status,200);
  const paid=await req('/sandbox/api/orders',{token:actors.restaurant.token});
  assert.equal(paid.data.orders[0].payment_status,'PAID');
  assert.equal((await req('/sandbox/api/orders/'+order.id+'/status',{method:'POST',token:actors.restaurant.token,body:{status:'ACCEPTED'}})).status,200);
  assert.equal((await req('/sandbox/api/orders/'+order.id+'/status',{method:'POST',token:actors.restaurant.token,body:{status:'READY'}})).status,200);
  const deadline=Date.now()+5000;let offer;
  while(!offer&&Date.now()<deadline){
    const response=await req('/sandbox/api/riders/'+actors.rider.id+'/offers',{token:actors.rider.token});
    offer=response.data.offers[0];
    if(!offer)await wait(20);
  }
  assert.ok(offer,'ready order should be dispatched to the demo rider');
  const accepted=await req('/sandbox/api/riders/'+actors.rider.id+'/offers/'+offer.offer_id+'/accept',{
    method:'POST',token:actors.rider.token,body:{}
  });
  assert.equal(accepted.status,200);
  assert.equal(accepted.data.order.rider_id,actors.rider.id);
  await req('/sandbox/api/riders/'+actors.rider.id+'/location',{
    method:'POST',token:actors.rider.token,body:{lat:13.021,lng:80.231}
  });
  const controller=new AbortController();t.after(()=>controller.abort());
  const tracking=await fetch(base+'/sandbox/api/orders/'+order.id+'/track',{
    headers:{Authorization:'Bearer '+actors.customer.token},signal:controller.signal
  });
  assert.equal(tracking.status,200);
  const reader=tracking.body.getReader(),decoder=new TextDecoder();let buffer='';
  while(!buffer.includes('\n\n')){
    const {value,done}=await reader.read();
    if(done)throw new Error('Sandbox tracking SSE ended before its initial snapshot');
    buffer+=decoder.decode(value,{stream:true});
  }
  const frame=buffer.split('\n').find(line=>line.startsWith('data: '));
  const snapshot=JSON.parse(frame.slice(6));
  assert.equal(snapshot.rider_id,actors.rider.id);
  assert.equal(snapshot.rider_location.lat,13.021);
  assert.equal((await system.db.get('SELECT COUNT(*) n FROM orders')).n,0);
  assert.equal((await system.demoSandbox.db.get('SELECT COUNT(*) n FROM orders')).n,1);
});
test('READY transaction enqueues only; nearest rider, parallel accept, capacity release and cancellation',async t=>{
  const f=await fixture(t);const a=await f.actors(1,1);const rider=a.riders[0];
  f.system.dispatch.stop();
  const [o1,o2]=await Promise.all([f.create(a),f.create(a)]);
  await Promise.all([f.ready(a,o1),f.ready(a,o2)]);
  assert.equal((await f.system.db.get('SELECT COUNT(*) n FROM jobs')).n,2);
  assert.equal((await f.system.db.get('SELECT COUNT(*) n FROM offers')).n,0);
  f.system.dispatch.start();
  const offer=await f.until(async()=> (await f.offers(rider)).data.offers[0]);
  assert.equal((await f.offers(rider)).data.offers.length,1);
  const accepts=await Promise.all(Array.from({length:20},()=>f.accept(rider,offer)));
  assert.ok(accepts.every(r=>r.status===200));
  assert.equal((await f.system.db.get("SELECT COUNT(*) n FROM offers WHERE status='ACCEPTED'")).n,1);
  assert.equal((await f.system.db.get("SELECT COUNT(*) n FROM orders WHERE rider_id=$1",rider.id)).n,1);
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
  await f.system.db.run('UPDATE riders SET last_seen=$1 WHERE id=$2',Date.now()-61000,offline.id);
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
test('admin bootstrap persists across application restart and does not overwrite an existing password',async t=>{
  const database=new PGlite();
  const pool=createPglitePool(database,{closeOnEnd:false});
  const config={...configFromEnv({}),databaseUrl:undefined,dbOptions:{pool},
    jwtSecret:'testing-secret-at-least-32-characters-long',webhookSecret:secret,
    adminEmail:'admin@example.test',adminPassword:'initial-admin-password'};
  const first=await createSystem(config);
  const systems=[first];
  t.after(async()=>{for(const system of systems)await system.close();await database.close();});
  const login=await first.auth.login({email:config.adminEmail,password:config.adminPassword});
  assert.equal(login.role,'admin');
  await first.close();
  const restarted=await createSystem({...config,adminPassword:'replacement-admin-password'});
  systems.push(restarted);
  assert.equal((await restarted.auth.login({email:config.adminEmail,password:config.adminPassword})).role,'admin');
  await assert.rejects(restarted.auth.login({email:config.adminEmail,password:'replacement-admin-password'}),e=>e.code==='BAD_CREDENTIALS');
  assert.equal((await restarted.db.get('SELECT COUNT(*) n FROM actors')).n,1);
});
test('a committed dispatch job is resumed after application restart',async t=>{
  const database=new PGlite();
  const pool=createPglitePool(database,{closeOnEnd:false});
  const config={...configFromEnv({}),databaseUrl:undefined,dbOptions:{pool},
    jwtSecret:'testing-secret-at-least-32-characters-long',webhookSecret:secret};
  const first=await createSystem(config);
  const systems=[first];
  t.after(async()=>{for(const system of systems)await system.close();await database.close();});
  const [customer,restaurant,rider]=await first.db.tx(async()=>{
    const customer=await first.auth.addActor({role:'customer',name:'Customer',location:center});
    const restaurant=await first.auth.addActor({role:'restaurant',name:'Kitchen',location:center});
    const rider=await first.auth.addActor({role:'rider',name:'Rider',location:center,online:true});
    return [customer,restaurant,rider];
  });
  const created=await first.orders.create(customer,{
    restaurant_id:restaurant.id,items:[{name:'Rice',quantity:1,price:249}],
    total:249,pickup:center,dropoff:{lat:13.03,lng:80.24}
  },randomUUID());
  await first.db.run("UPDATE orders SET payment_status='PAID' WHERE id=$1",created.order.id);
  await first.orders.change(restaurant,created.order.id,{status:'ACCEPTED'});
  await first.orders.change(restaurant,created.order.id,{status:'READY'});
  first.dispatch.stop();
  await first.close();

  const restarted=await createSystem(config);
  systems.push(restarted);
  let offers=[];
  const deadline=Date.now()+5000;
  while(!offers.length&&Date.now()<deadline){
    offers=await restarted.dispatch.offers(rider,rider.id);
    if(!offers.length)await wait(20);
  }
  assert.equal(offers.length,1);
  const accepted=await restarted.dispatch.accept(rider,rider.id,offers[0].offer_id);
  assert.equal(accepted.accepted,true);
  assert.equal((await restarted.db.get('SELECT rider_id FROM orders WHERE id=$1',created.order.id)).rider_id,rider.id);
  assert.equal((await restarted.db.get('SELECT COUNT(*) n FROM jobs')).n,0);
});
test('dispatch worker retries after a transient polling and scheduling failure',async t=>{
  const f=await fixture(t);
  f.system.dispatch.stop();
  const originalAll=f.system.db.all.bind(f.system.db);
  const originalGet=f.system.db.get.bind(f.system.db);
  let duePolls=0;
  let failSchedule=true;
  f.system.db.all=async(sql,...params)=>{
    if(sql.startsWith('SELECT order_id FROM jobs WHERE run_at<=$1')){
      duePolls++;
      if(duePolls===1)throw new Error('test-only transient database failure');
    }
    return originalAll(sql,...params);
  };
  f.system.db.get=async(sql,...params)=>{
    if(sql.startsWith('SELECT MIN(run_at) run_at FROM jobs')&&failSchedule){
      failSchedule=false;
      throw new Error('test-only transient database failure');
    }
    return originalGet(sql,...params);
  };
  f.system.dispatch.start();
  await f.until(async()=>duePolls>=2,3000);
  f.system.dispatch.stop();
  assert.ok(duePolls>=2);
});
test('100 riders, 300 ready orders: no overbooking or double assignment',async t=>{
  const f=await fixture(t,{offerMs:120000,offlineMs:3600000});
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
        for(const r of results){assert.equal(r.status,200,JSON.stringify(r.data));assert.ok(!accepted.has(r.data.order_id));accepted.set(r.data.order_id,rider.id);}
        const active=(await f.system.db.get("SELECT COUNT(*) n FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP')",rider.id)).n;
        maxLoad=Math.max(maxLoad,active);assert.ok(active<=2);
        for(const r of results){const o={id:r.data.order_id};assert.equal((await f.status(o,rider,'PICKED_UP')).status,200);assert.equal((await f.status(o,rider,'DELIVERED')).status,200);}
      }));
    }
    return accepted.size===300;
  },120000);
  assert.equal(maxLoad,2);assert.equal((await f.system.db.get("SELECT COUNT(*) n FROM orders WHERE status='DELIVERED'")).n,300);
  assert.equal((await f.system.db.get("SELECT COUNT(*) n FROM offers WHERE status='ACCEPTED'")).n,300);
});
