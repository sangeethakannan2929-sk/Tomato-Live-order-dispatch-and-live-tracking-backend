import { randomUUID,createHash } from 'node:crypto';
import { z } from 'zod';
import { coords,idSchema,money,parse,cents,fail } from './http.js';
import { audit } from './db.js';

export const statuses=['PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED'];
const item=z.object({
  id:idSchema.optional(), name:z.string().trim().min(1).max(150).optional(),
  quantity:z.number().int().min(1).max(100).default(1), price:money.optional()
}).refine(i=>i.id||i.name,'Each item needs a name or ID');
const orderInput=z.object({restaurant_id:idSchema,items:z.array(item).max(100).default([]),
  total:money.optional(),pickup:coords.optional(),dropoff:coords.optional()});
const iso=t=>t==null?null:new Date(t).toISOString();
export function orderJson(row){
  return {
    id:row.id,status:row.status,total:row.total_cents/100,payment_status:row.payment_status,
    restaurant_id:row.restaurant_id,customer_id:row.customer_id,rider_id:row.rider_id,assigned_rider_id:row.rider_id,
    items:typeof row.items==='string'?JSON.parse(row.items):row.items,pickup:{lat:row.pickup_lat,lng:row.pickup_lng},dropoff:{lat:row.dropoff_lat,lng:row.dropoff_lng},
    created_at:iso(row.created_at),updated_at:iso(row.updated_at),ready_at:iso(row.ready_at),
    assigned_at:iso(row.assigned_at),picked_up_at:iso(row.picked_up_at),delivered_at:iso(row.delivered_at)
  };
}
function coordinateAlias(point,lat,lng) {
  if(point!==undefined) {
    if(point===null||typeof point!=='object')return point;
    return {lat:point.lat??point.latitude,lng:point.lng??point.lon??point.longitude};
  }
  if(lat!==undefined||lng!==undefined)return {lat,lng};
  return undefined;
}
function normalizeOrder(body){
  if(!body||typeof body!=='object'||Array.isArray(body))fail(400,'INVALID_INPUT','Expected an order object');
  return parse(orderInput,{
    restaurant_id:body.restaurant_id??body.restaurantId,
    total:body.total??body.amount??body.total_amount??body.totalAmount,
    items:Array.isArray(body.items)?body.items.map(i=>i&&typeof i==='object'?{id:i.id??i.item_id??i.menu_item_id??i.menuItemId??i.product_id,name:i.name,quantity:i.quantity??i.qty,price:i.price??i.unit_price??i.unitPrice}:i):body.items,
    pickup:coordinateAlias(body.pickup??body.restaurant_location??body.pickup_location??body.restaurantLocation,body.pickup_lat??body.restaurant_lat,body.pickup_lng??body.restaurant_lng),
    dropoff:coordinateAlias(body.dropoff??body.delivery??body.delivery_location??body.dropoff_location??body.customer_location??body.deliveryLocation??body.delivery_address,body.dropoff_lat??body.delivery_lat??body.customer_lat,body.dropoff_lng??body.delivery_lng??body.customer_lng)
  });
}
export function createOrders(db,auth){
  async function get(id,forUpdate=false){
    const row=await db.get(`SELECT * FROM orders WHERE id=$1${forUpdate?' FOR UPDATE':''}`,id);
    if(!row)fail(404,'ORDER_NOT_FOUND','Order not found');
    return row;
  }
  async function visible(actor,row){
    if(actor.role==='admin'||actor.id===row.customer_id||actor.id===row.restaurant_id||actor.id===row.rider_id)return;
    // Riders may inspect an order while a live offer is addressed to them.
    if(actor.role==='rider'&&await db.get("SELECT id FROM offers WHERE order_id=$1 AND rider_id=$2 AND status='PENDING' AND expires_at>$3",row.id,actor.id,Date.now()))return;
    fail(403,'FORBIDDEN','You cannot access this order');
  }
  async function create(actor,body,key){
    auth.requireRole(actor,'customer');
    if(typeof key!=='string'||!key.trim()||key.length>160)fail(400,'IDEMPOTENCY_KEY_REQUIRED','Provide an Idempotency-Key header (1–160 characters)');
    const payload=normalizeOrder(body);
    if(body.customer_id&&body.customer_id!==actor.id)fail(403,'FORBIDDEN','Cannot order for another customer');
    const fingerprint=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    return db.tx(async()=>{
      const existing=await db.get('SELECT * FROM orders WHERE customer_id=$1 AND idempotency_key=$2',actor.id,key);
      if(existing){
        if(existing.request_hash!==fingerprint)fail(409,'IDEMPOTENCY_CONFLICT','Idempotency key already used for a different request');
        return {order:orderJson(existing),replayed:true};
      }
      const restaurant=await db.get("SELECT * FROM actors WHERE id=$1 AND role='restaurant'",payload.restaurant_id);
      if(!restaurant)fail(404,'RESTAURANT_NOT_FOUND','Restaurant not found');
      const customer=await db.get('SELECT * FROM actors WHERE id=$1',actor.id);
      const pickup=payload.pickup??(restaurant.lat==null?null:{lat:restaurant.lat,lng:restaurant.lng});
      const dropoff=payload.dropoff??(customer.lat==null?null:{lat:customer.lat,lng:customer.lng});
      if(!pickup||!dropoff)fail(400,'LOCATION_REQUIRED','Provide pickup and dropoff coordinates');
      const total=payload.total??(payload.items.length&&payload.items.every(i=>i.price!==undefined)?payload.items.reduce((sum,i)=>sum+cents(i.price)*i.quantity,0)/100:undefined);
      if(total===undefined)fail(400,'TOTAL_REQUIRED','Supply total or priced items');
      const totalCents=cents(parse(money,total));
      const id=randomUUID(),now=Date.now();
      const inserted=await db.run(`INSERT INTO orders(id,customer_id,restaurant_id,status,total_cents,items,pickup_lat,pickup_lng,dropoff_lat,dropoff_lng,created_at,updated_at,idempotency_key,request_hash)
        VALUES($1,$2,$3,'PLACED',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT(customer_id,idempotency_key) DO NOTHING RETURNING id`,
      id,actor.id,restaurant.id,totalCents,JSON.stringify(payload.items),pickup.lat,pickup.lng,dropoff.lat,dropoff.lng,now,now,key,fingerprint);
      if(inserted.changes===0){
        const concurrent=await db.get('SELECT * FROM orders WHERE customer_id=$1 AND idempotency_key=$2',actor.id,key);
        if(!concurrent)throw new Error('Idempotency conflict without a committed order');
        if(concurrent.request_hash!==fingerprint)fail(409,'IDEMPOTENCY_CONFLICT','Idempotency key already used for a different request');
        return {order:orderJson(concurrent),replayed:true};
      }
      await audit(db,id,'PLACED',now);
      return {order:orderJson(await get(id)),replayed:false};
    });
  }
  async function change(actor,id,body){
    const target=parse(z.enum(statuses),typeof body?.status==='string'?body.status.toUpperCase():body?.status);
    return db.tx(async()=>{
      const order=await get(id,true);await visible(actor,order);
      const restaurant=actor.role==='restaurant'&&actor.id===order.restaurant_id;
      const rider=actor.role==='rider'&&actor.id===order.rider_id;
      const admin=actor.role==='admin';
      const customer=actor.role==='customer'&&actor.id===order.customer_id;
      if(target==='ACCEPTED'||target==='READY'){if(!restaurant&&!admin)fail(403,'FORBIDDEN','Only this restaurant or admin may update preparation status');}
      else if(target==='PICKED_UP'||target==='DELIVERED'){if(!rider&&!admin)fail(403,'FORBIDDEN','Only the assigned rider or admin may update delivery status');}
      else if(target==='CANCELLED'){if(!customer&&!restaurant&&!admin)fail(403,'FORBIDDEN','Cannot cancel this order');}
      else fail(409,'ILLEGAL_TRANSITION','Cannot change an order back to PLACED');
      if(order.status===target)return orderJson(order); // harmless retry after auth
      const next={PLACED:'ACCEPTED',ACCEPTED:'READY',READY:'PICKED_UP',PICKED_UP:'DELIVERED'};
      if(target==='CANCELLED'){
        const allowed=customer?['PLACED','ACCEPTED']:['PLACED','ACCEPTED','READY'];
        if(!allowed.includes(order.status))fail(409,'ILLEGAL_TRANSITION','Cannot cancel at this stage');
      }else if(next[order.status]!==target)fail(409,'ILLEGAL_TRANSITION',`Cannot move from ${order.status} to ${target}`);
      if(target==='ACCEPTED'&&order.payment_status!=='PAID')fail(409,'PAYMENT_REQUIRED','Payment must succeed before restaurant acceptance');
      if(target==='PICKED_UP'&&!order.rider_id)fail(409,'RIDER_REQUIRED','No rider assigned yet');
      const now=Date.now();
      await db.run('UPDATE orders SET status=$1,updated_at=$2 WHERE id=$3',target,now,id);
      if(target==='READY'){
        await db.run('UPDATE orders SET ready_at=$1 WHERE id=$2',now,id);
        // Transactional enqueue: no lost READY order if the HTTP process crashes.
        await db.run('INSERT INTO jobs(order_id,run_at,round_started_at) VALUES($1,$2,$3)',id,now,now);
      }
      if(target==='PICKED_UP')await db.run('UPDATE orders SET picked_up_at=$1 WHERE id=$2',now,id);
      if(target==='DELIVERED')await db.run('UPDATE orders SET delivered_at=$1 WHERE id=$2',now,id);
      if(target==='CANCELLED'){
        await db.run("UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status='PENDING'",id);
        await db.run('DELETE FROM jobs WHERE order_id=$1',id);
      }
      // Capacity is computed from active orders and pending offers, so no
      // counter can drift. Delivered/cancelled orders no longer occupy a slot.
      await audit(db,id,target,now);
      return orderJson(await get(id));
    });
  }
  async function list(actor){
    let rows;
    if(actor.role==='admin')rows=await db.all('SELECT * FROM orders ORDER BY created_at DESC LIMIT 500');
    else if(actor.role==='customer')rows=await db.all('SELECT * FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 500',actor.id);
    else if(actor.role==='restaurant')rows=await db.all('SELECT * FROM orders WHERE restaurant_id=$1 ORDER BY created_at DESC LIMIT 500',actor.id);
    else rows=await db.all('SELECT * FROM orders WHERE rider_id=$1 ORDER BY created_at DESC LIMIT 500',actor.id);
    return rows.map(orderJson);
  }
  return {get,visible,create,change,list};
}
