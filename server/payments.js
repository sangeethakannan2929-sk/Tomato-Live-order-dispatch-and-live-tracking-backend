import { createHmac,timingSafeEqual,randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parse,fail,idSchema,money,cents } from './http.js';
import { audit } from './db.js';
import { orderJson } from './orders.js';
const eventSchema=z.object({id:idSchema,type:z.literal('payment.succeeded'),data:z.object({order_id:idSchema,amount:money})});
export function signature(secret,raw,timestamp=Math.floor(Date.now()/1000)){
  return 't='+timestamp+',v1='+createHmac('sha256',secret).update(String(timestamp)+'.').update(raw).digest('hex');
}
export function createPayments(db,config,orders,auth){
  function verify(raw,header){
    // Verify against original bytes, never JSON.stringify(parsedBody).
    if(!Buffer.isBuffer(raw)||typeof header!=='string')fail(401,'INVALID_SIGNATURE','Missing webhook signature');
    const parts=header.split(',').map(p=>p.trim());
    const times=parts.filter(p=>/^t=\d+$/.test(p));
    const hashes=parts.filter(p=>/^v1=[a-fA-F0-9]{64}$/.test(p));
    if(times.length!==1||hashes.length!==1||parts.length!==2)fail(401,'INVALID_SIGNATURE','Malformed webhook signature');
    const timestamp=Number(times[0].slice(2));
    if(!Number.isSafeInteger(timestamp)||Math.abs(Math.floor(Date.now()/1000)-timestamp)>300)fail(401,'STALE_SIGNATURE','Webhook timestamp outside the five-minute window');
    const expected=createHmac('sha256',config.webhookSecret).update(times[0].slice(2)+'.').update(raw).digest();
    const actual=Buffer.from(hashes[0].slice(3),'hex');
    if(!timingSafeEqual(expected,actual))fail(401,'INVALID_SIGNATURE','Webhook signature mismatch');
  }
  async function handle(raw,header){
    verify(raw,header);
    let event;
    try{event=JSON.parse(raw.toString('utf8'));}catch{fail(400,'INVALID_JSON','Invalid webhook JSON');}
    event=parse(eventSchema,event);
    return db.tx(async()=>{
      if(await db.get('SELECT id FROM payment_events WHERE id=$1',event.id))fail(409,'REPLAYED_EVENT','This payment event was already processed');
      const order=await db.get('SELECT * FROM orders WHERE id=$1 FOR UPDATE',event.data.order_id);
      if(!order)fail(404,'ORDER_NOT_FOUND','Order not found');
      if(cents(event.data.amount)!==order.total_cents)fail(422,'AMOUNT_MISMATCH','Payment amount does not match order total');
      if(order.status!=='PLACED'||order.payment_status==='PAID')fail(409,'PAYMENT_NOT_PENDING','Order is no longer awaiting payment');
      const now=Date.now();
      const inserted=await db.run(
        'INSERT INTO payment_events(id,order_id,amount_cents,processed_at) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING RETURNING id',
        event.id,order.id,order.total_cents,now
      );
      if(inserted.changes===0)fail(409,'REPLAYED_EVENT','This payment event was already processed');
      await db.run("UPDATE orders SET payment_status='PAID',updated_at=$1 WHERE id=$2",now,order.id);
      await audit(db,order.id,'PAYMENT_SUCCEEDED',now);
      return {received:true,order:orderJson(await orders.get(order.id))};
    });
  }
  async function mock(actor,id){
    if(!config.mockPayments)fail(404,'NOT_FOUND','Mock payments disabled');
    auth.requireRole(actor,'customer');const order=await orders.get(id);await orders.visible(actor,order);
    if(order.payment_status==='PAID')return {received:true,order:orderJson(order)};
    const raw=Buffer.from(JSON.stringify({id:'mock_'+randomUUID(),type:'payment.succeeded',data:{order_id:id,amount:order.total_cents/100}}));
    return handle(raw,signature(config.webhookSecret,raw));
  }
  return {handle,mock};
}
