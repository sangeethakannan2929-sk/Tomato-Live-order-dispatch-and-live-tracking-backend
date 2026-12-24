import { z } from 'zod';
import { parse,idSchema,fail } from './http.js';
import { trackingSnapshot } from './tracking.js';

export async function classifyDelay(db,row,config,now=Date.now()){
  const age=now-row.updated_at, mins=n=>n*60000;
  const stateAge=now-(row.status==='READY'?row.ready_at:row.status==='PICKED_UP'?row.picked_up_at:row.status==='DELIVERED'?row.delivered_at:row.created_at);
  const rider=row.rider_id?await db.get('SELECT last_seen FROM riders WHERE id=$1',row.rider_id):null;
  const pending=await db.get("SELECT id FROM offers WHERE order_id=$1 AND status='PENDING' AND expires_at>$2",row.id,now);
  const expired=(await db.get("SELECT COUNT(*) n FROM offers WHERE order_id=$1 AND status='EXPIRED'",row.id)).n;
  const result=(code,late,explanation)=>({code,is_late:!!late,explanation});
  if(row.status==='CANCELLED')return result('CANCELLED',false,'The order was cancelled.');
  if(row.status==='DELIVERED')return result('DELIVERED',false,'The order is marked delivered.');
  if(row.payment_status!=='PAID')return result('PAYMENT_PENDING',stateAge>mins(5),'Payment has not been confirmed.');
  if(row.status==='PLACED')return result('RESTAURANT_ACCEPTANCE_PENDING',age>mins(5),'Payment is confirmed; the restaurant has not accepted the order yet.');
  if(row.status==='ACCEPTED')return result('PREPARING',age>mins(20),'The restaurant has accepted the order but has not marked it ready.');
  if(row.status==='READY'&&!row.rider_id){
    if(pending)return result('OFFER_PENDING',stateAge>mins(2),'A rider offer is currently awaiting acceptance.');
    return result(expired?'OFFER_EXPIRED':'AWAITING_RIDER',stateAge>mins(2),expired?'At least one rider offer expired; dispatch is searching again.':'The food is ready and no rider has been assigned yet.');
  }
  if(rider&&(!rider.last_seen||rider.last_seen<=now-config.offlineMs))return result('RIDER_OFFLINE',true,'The assigned rider has not sent a location update in the last 60 seconds.');
  if(row.status==='READY')return result('AWAITING_PICKUP',now-row.assigned_at>mins(10),'A rider has been assigned, but pickup has not been confirmed.');
  return result('IN_TRANSIT',stateAge>mins(45),'The rider has picked up the food. The system has no verified traffic or route-delay data.');
}

const toolNames=['get_order_status','get_rider_location','classify_delay'];
const tools=toolNames.map(name=>({
  type:'function',
  function:{name,description:{get_order_status:'Read the actual status and payment state for this authorized order.',get_rider_location:'Read the current rider location, online status and estimated travel time.',classify_delay:'Read the evidence-backed delay category for the order.'}[name],parameters:{type:'object',properties:{},additionalProperties:false},strict:true}
}));
async function chooseTools(question,config){
  // Optional model call: the model chooses tools, never supplies order facts.
  // The actual response is rendered from validated tool outputs below.
  if(!config.openaiKey)return {names:toolNames,mode:'local-tool-router'};
  try{
    const response=await fetch('https://api.openai.com/v1/chat/completions',{
      method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.openaiKey},
      signal:AbortSignal.timeout(8000),
      body:JSON.stringify({model:config.openaiModel,messages:[
        {role:'system',content:'You route food delivery support requests to functions. Always call get_order_status, get_rider_location and classify_delay. Do not write a factual answer yourself.'},
        {role:'user',content:question}
      ],tools,tool_choice:'required',parallel_tool_calls:true})
    });
    if(!response.ok)throw new Error('Provider unavailable');
    const data=await response.json();
    const chosen=data.choices?.[0]?.message?.tool_calls?.map(c=>c.function?.name).filter(n=>toolNames.includes(n))||[];
    if(!chosen.length)throw new Error('No supported tools returned');
    // Mandatory facts are retrieved even if the model requests only a subset.
    return {names:[...new Set([...chosen,...toolNames])],mode:'llm-tool-router'};
  }catch{return {names:toolNames,mode:'local-tool-router'};}
}
export function createSupport(db,config,orders){
  async function ask(actor,body){
    const input=parse(z.object({order_id:idSchema.optional(),question:z.string().trim().min(1).max(1000)}),
      {order_id:body?.order_id??body?.orderId,question:body?.question??body?.message??body?.query});
    let orderId=input.order_id;
    if(!orderId&&actor.role==='customer')orderId=(await db.get("SELECT id FROM orders WHERE customer_id=$1 ORDER BY CASE WHEN status IN ('DELIVERED','CANCELLED') THEN 1 ELSE 0 END,created_at DESC LIMIT 1",actor.id))?.id;
    if(!orderId)fail(400,'ORDER_REQUIRED','Provide an order_id');
    await orders.visible(actor,await orders.get(orderId));
    const router=await chooseTools(input.question,config);
    // Re-check authorization after awaiting network. Tools close over a single
    // authorized order; a model cannot ask for arbitrary IDs or run SQL.
    const row=await orders.get(orderId);await orders.visible(actor,row);
    const snapshot=await trackingSnapshot(db,row,config),delay=await classifyDelay(db,row,config);
    const implementations={
      get_order_status:()=>({id:row.id,status:row.status,payment_status:row.payment_status}),
      get_rider_location:()=>({rider_id:snapshot.rider_id,rider_location:snapshot.rider_location,eta_minutes:snapshot.eta_minutes}),
      classify_delay:()=>delay
    };
    const results={};
    for(const name of router.names)results[name]=implementations[name]();
    const status=results.get_order_status,location=results.get_rider_location,reason=results.classify_delay;
    const lateQuestion=/late|delay|taking|long|why/i.test(input.question);
    const etaText=location.eta_minutes===null?'A reliable rider ETA is not available yet.':status.status==='DELIVERED'?'Delivery is complete.':`Estimated arrival: about ${location.eta_minutes} minute${location.eta_minutes===1?'':'s'} (distance-based estimate).`;
    const prefix=lateQuestion?(reason.is_late?'The order has passed a configured delay threshold. ':'There is no confirmed overdue threshold for this order yet. '):'';
    return {answer:`${prefix}Order status: ${status.status}. ${reason.explanation} ${['CANCELLED','DELIVERED'].includes(status.status)?'':etaText}`.trim(),
      order_id:orderId,status:status.status,eta_minutes:location.eta_minutes,delay_reason:reason.code,delay:reason,tools_used:router.names,mode:router.mode,tool_results:results};
  }
  return {ask};
}
