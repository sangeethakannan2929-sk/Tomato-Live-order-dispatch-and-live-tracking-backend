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
const toolDescriptions={
  get_order_status:'Read the actual status and payment state for this authorized order.',
  get_rider_location:'Read the current rider location, online status and estimated travel time.',
  classify_delay:'Read the evidence-backed delay category for the order.'
};
const tools=toolNames.map(name=>({
  type:'function',
  function:{
    name,
    description:toolDescriptions[name],
    parameters:{type:'object',properties:{},required:[],additionalProperties:false}
  }
}));
const isRecord=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

class ProviderError extends Error {
  constructor(reason){super(reason);this.reason=reason;}
}

function completionsUrl(baseUrl){
  let url;
  try{url=new URL(baseUrl||'https://api.openai.com/v1');}
  catch{throw new ProviderError('provider_configuration_invalid');}
  const hostname=url.hostname.replace(/^\[|\]$/g,'').toLowerCase();
  const localHttp=url.protocol==='http:'&&['localhost','127.0.0.1','::1'].includes(hostname);
  if((url.protocol!=='https:'&&!localHttp)||url.username||url.password||url.search||url.hash)
    throw new ProviderError('provider_configuration_invalid');
  url.pathname=url.pathname.replace(/\/+$/,'')+'/chat/completions';
  return url.toString();
}

async function requestCompletion(config,messages,options={},phase='initial'){
  if(!config.aiApiKey)throw new ProviderError('provider_not_configured');
  const url=completionsUrl(config.aiBaseUrl);
  let response;
  try{
    response=await fetch(url,{
      method:'POST',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+config.aiApiKey},
      signal:AbortSignal.timeout(8000),
      body:JSON.stringify({model:config.aiModel||'gpt-4.1-mini',messages,...options})
    });
  }catch{
    throw new ProviderError('provider_unavailable');
  }
  if(!response.ok){
    console.error('AI provider request failed',{phase,status:response.status});
    throw new ProviderError('provider_http_error');
  }
  let payload;
  try{payload=await response.json();}
  catch{throw new ProviderError('provider_response_invalid');}
  const message=payload?.choices?.[0]?.message;
  if(!isRecord(message))throw new ProviderError('provider_response_invalid');
  return message;
}

function parseToolCalls(message,allowedNames=toolNames){
  const calls=message.tool_calls;
  if(!Array.isArray(calls)||!calls.length||calls.length>toolNames.length)
    throw new ProviderError('provider_tool_calls_invalid');
  const ids=new Set(),names=new Set();
  return calls.map(call=>{
    const id=call?.id,name=call?.function?.name;
    if(typeof id!=='string'||!id||ids.has(id)||!allowedNames.includes(name)||names.has(name)||call.type!=='function')
      throw new ProviderError('provider_tool_calls_invalid');
    let args;
    try{
      args=typeof call.function.arguments==='string'
        ?JSON.parse(call.function.arguments||'{}')
        :call.function.arguments??{};
    }catch{throw new ProviderError('provider_tool_arguments_invalid');}
    if(!isRecord(args)||Object.keys(args).length)
      throw new ProviderError('provider_tool_arguments_invalid');
    ids.add(id);names.add(name);
    return {id,type:'function',function:{name,arguments:'{}'}};
  });
}

function assistantToolMessage(message,calls){
  const continuation={role:'assistant',tool_calls:calls};
  if(typeof message.content==='string')continuation.content=message.content;
  if(typeof message.reasoning==='string')continuation.reasoning=message.reasoning;
  if(typeof message.reasoning_content==='string')continuation.reasoning_content=message.reasoning_content;
  return continuation;
}

function requiredToolsForQuestion(question){
  const asksForLocation=/\b(?:where|track(?:ing)?|location|rider|eta|arrival|arrive)\b/i.test(question);
  const asksForDelay=/\b(?:late|delay(?:ed)?|stuck|overdue|taking\s+(?:so\s+)?long)\b/i.test(question);
  const asksForStatus=/\b(?:status|payment|paid|delivered|placed|accepted|ready|progress)\b/i.test(question);
  const asksForCompleteUpdate=/\b(?:complete|full|overall)\b.*\b(?:order|delivery|update|details)\b/i.test(question);
  if(asksForCompleteUpdate)return [...toolNames];
  const required=[];
  if(asksForLocation||asksForDelay||asksForStatus)required.push('get_order_status');
  if(asksForLocation)required.push('get_rider_location');
  if(asksForDelay)required.push('classify_delay');
  return required;
}

function canonicalJson(value){
  if(Array.isArray(value))return '['+value.map(canonicalJson).join(',')+']';
  if(isRecord(value))return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonicalJson(value[key])).join(',')+'}';
  return JSON.stringify(value);
}

function expectedSummary(results,toolsUsed){
  const status=results.get_order_status;
  const location=results.get_rider_location;
  const delay=results.classify_delay;
  const point=location?.rider_location;
  return {
    tools_used:toolsUsed,
    status:status?.status??null,
    payment_status:status?.payment_status??null,
    rider_location:point?{lat:point.lat,lng:point.lng,online:point.online}:null,
    eta_minutes:location?.eta_minutes??null,
    delay_reason:delay?.code??null,
    delay_explanation:delay?.explanation??null
  };
}

function validateProviderSummary(message,expected,results){
  if(typeof message.content!=='string')throw new ProviderError('provider_summary_invalid');
  let actual;
  try{actual=JSON.parse(message.content);}
  catch{throw new ProviderError('provider_summary_invalid');}
  if(!isRecord(actual))throw new ProviderError('provider_summary_mismatch');

  const has=(value,key)=>Object.prototype.hasOwnProperty.call(value,key);
  const allowedFields=new Set(Object.keys(expected));
  const mismatches=[];
  if(Object.keys(actual).some(key=>!allowedFields.has(key)))mismatches.push('unexpected_fields');

  for(const [key,value] of Object.entries(expected)){
    if(key==='tools_used'){
      const tools=actual.tools_used;
      if(!Array.isArray(tools)||tools.length!==value.length||
          new Set(tools).size!==tools.length||tools.some(name=>!value.includes(name)))
        mismatches.push('tools_used');
      continue;
    }

    if(key==='rider_location'){
      if(!has(actual,key)){
        if(value!==null)mismatches.push(key);
        continue;
      }
      const supplied=actual[key];
      if(value===null){
        if(supplied!==null)mismatches.push(key);
        continue;
      }
      if(!isRecord(supplied)){
        mismatches.push(key);
        continue;
      }
      const locationResult=results.get_rider_location;
      const sourcePoint=locationResult?.rider_location;
      const allowedLocation={
        lat:value.lat,
        lng:value.lng,
        online:value.online,
        last_seen:sourcePoint?.last_seen,
        rider_id:locationResult?.rider_id
      };
      for(const field of ['lat','lng','online']){
        if(!has(supplied,field)||canonicalJson(supplied[field])!==canonicalJson(value[field]))
          mismatches.push(`${key}.${field}`);
      }
      for(const field of Object.keys(supplied)){
        if(!has(allowedLocation,field)){
          mismatches.push(`${key}.unexpected_fields`);
        }else if(canonicalJson(supplied[field])!==canonicalJson(allowedLocation[field])){
          mismatches.push(`${key}.${field}`);
        }
      }
      continue;
    }

    if(!has(actual,key)){
      if(value!==null)mismatches.push(key);
    }else if(canonicalJson(actual[key])!==canonicalJson(value)){
      mismatches.push(key);
    }
  }

  if(mismatches.length){
    console.error('AI provider summary did not match tool results',{
      fields:[...new Set(mismatches)].sort()
    });
    throw new ProviderError('provider_summary_mismatch');
  }
}

function toolImplementations(db,row,config){
  return {
    get_order_status:async()=>({id:row.id,status:row.status,payment_status:row.payment_status}),
    get_rider_location:async()=>{
      const snapshot=await trackingSnapshot(db,row,config);
      return {rider_id:snapshot.rider_id,rider_location:snapshot.rider_location,eta_minutes:snapshot.eta_minutes};
    },
    classify_delay:async()=>classifyDelay(db,row,config)
  };
}

async function executeTools(names,implementations){
  const results={};
  for(const name of names)results[name]=await implementations[name]();
  return results;
}

function groundedAnswer(question,results){
  const status=results.get_order_status;
  const location=results.get_rider_location;
  const delay=results.classify_delay;
  const state=value=>String(value||'').toLowerCase().replaceAll('_',' ');
  const payment=status?.payment_status==='PAID'?'confirmed':'still pending';
  const statusText=status
    ?`Your order is ${state(status.status)}; payment is ${payment}.`
    :'I could not retrieve the order status.';
  const delayQuestion=/\b(?:late|delay(?:ed)?|stuck|overdue|taking\s+(?:so\s+)?long)\b/i.test(question);
  const locationQuestion=/\b(?:where|track(?:ing)?|location|rider|eta|arrival|arrive)\b/i.test(question);
  const completeQuestion=/\b(?:complete|full|overall)\b.*\b(?:order|delivery|update|details)\b/i.test(question);

  if(delayQuestion){
    if(status?.status==='DELIVERED')return `Your order has been delivered; payment is ${payment}.`;
  }

  if((locationQuestion||completeQuestion)&&status?.status==='DELIVERED')
    return `Your order has been delivered; payment is ${payment}.`;

  const parts=[statusText];
  if(delayQuestion||completeQuestion){
    if(delay?.code==='PAYMENT_PENDING'){
      if(!status||status.payment_status==='PAID')parts.push('Payment has not been confirmed.');
    }else if(delay){
      parts.push(delay.is_late?`It is delayed: ${delay.explanation}`:`No delay threshold has been crossed. ${delay.explanation}`);
    }else{
      parts.push('I could not retrieve a delay reason.');
    }
  }
  if(locationQuestion||completeQuestion){
    if(location?.rider_location){
      const point=location.rider_location;
      parts.push(`Rider is ${point.online?'online':'offline'} at ${point.lat}, ${point.lng}.`);
    }else if(location){
      parts.push('Rider location is not available yet.');
    }else{
      parts.push('Tracking details are not available yet.');
    }
    if(location?.eta_minutes==null)parts.push('No ETA is available yet.');
    else parts.push(`Estimated arrival: about ${location.eta_minutes} minute${location.eta_minutes===1?'':'s'}.`);
  }
  if(delayQuestion||locationQuestion||completeQuestion)return parts.join(' ');
  if(status)return statusText;
  if(delay)return delay.explanation;
  if(location?.eta_minutes!=null)return `Estimated arrival: about ${location.eta_minutes} minutes.`;
  return 'I could not retrieve current order details.';
}

function supportResponse({orderId,question,results,toolsUsed,mode,fallbackReason}){
  const status=results.get_order_status;
  const location=results.get_rider_location;
  const delay=results.classify_delay;
  const response={
    answer:groundedAnswer(question,results),
    order_id:orderId,
    status:status?.status??null,
    payment_status:status?.payment_status??null,
    rider_location:location?.rider_location??null,
    eta_minutes:location?.eta_minutes??null,
    delay_reason:delay?.code??null,
    delay:delay??null,
    tools_used:toolsUsed,
    mode,
    tool_results:results
  };
  if(fallbackReason){
    response.fallback_mode='deterministic';
    response.fallback_reason=fallbackReason;
  }
  return response;
}

async function modelToolCycle(question,config,getImplementations,state){
  const system='You are a food-delivery support tool router. Select only the provided tools needed to answer the customer. For delivery location or arrival-time questions, call get_order_status and get_rider_location. For delay questions, call get_order_status and classify_delay. For a complete order update, call all three, using additional turns if needed. Tool arguments must be empty. Do not answer from memory. After all relevant tool results arrive, return only a JSON object with exactly the fields tools_used, status, payment_status, rider_location, eta_minutes, delay_reason, and delay_explanation. Include every field and use null when unavailable. tools_used must contain each tool that returned results exactly once; its order does not matter. rider_location must be null or an object containing exactly lat, lng, and online. Copy only facts from the tool results. Do not infer or add facts.';
  const messages=[{role:'system',content:system},{role:'user',content:question}];
  const requiredNames=requiredToolsForQuestion(question);
  state.requiredNames=requiredNames;
  const initialTools=requiredNames.length
    ?tools.filter(tool=>requiredNames.includes(tool.function.name))
    :tools;
  const parallelToolCalls=!/^openai\/gpt-oss(?:-|$)/i.test(config.aiModel||'');
  let offeredTools=initialTools;
  let message=await requestCompletion(
    config,messages,
    {tools:offeredTools,tool_choice:'required',parallel_tool_calls:parallelToolCalls},
    'tool_selection'
  );
  const names=[];
  const results={};
  while(true){
    const calls=Array.isArray(message.tool_calls)&&message.tool_calls.length
      ?parseToolCalls(message,offeredTools.map(tool=>tool.function.name))
      :null;
    if(!calls){
      if(!names.length)throw new ProviderError('provider_tool_calls_invalid');
      validateProviderSummary(message,expectedSummary(results,names),results);
      return {results,names};
    }
    if(calls.some(call=>names.includes(call.function.name)))
      throw new ProviderError('provider_tool_calls_invalid');
    const implementations=await getImplementations();
    const batch=await executeTools(calls.map(call=>call.function.name),implementations);
    Object.assign(results,batch);
    names.push(...calls.map(call=>call.function.name));
    state.names=[...names];
    state.results={...results};
    messages.push(assistantToolMessage(message,calls));
    for(const call of calls){
      messages.push({
        role:'tool',
        tool_call_id:call.id,
        name:call.function.name,
        content:JSON.stringify(results[call.function.name])
      });
    }
    const requiredRemaining=requiredNames.filter(name=>!names.includes(name));
    const remainingTools=requiredNames.length
      ?tools.filter(tool=>requiredRemaining.includes(tool.function.name))
      :tools.filter(tool=>!names.includes(tool.function.name));
    const options=remainingTools.length
      ?{
        tools:remainingTools,
        tool_choice:requiredRemaining.length?'required':'auto',
        parallel_tool_calls:parallelToolCalls
      }
      :{};
    offeredTools=remainingTools;
    message=await requestCompletion(
      config,messages,options,
      remainingTools.length?'tool_result_followup':'final_summary'
    );
  }
}

export function createSupport(db,config,orders){
  async function ask(actor,body){
    const input=parse(z.object({order_id:idSchema.optional(),question:z.string().trim().min(1).max(1000)}),
      {order_id:body?.order_id??body?.orderId,question:body?.question??body?.message??body?.query});
    let orderId=input.order_id;
    if(!orderId&&actor.role==='customer')orderId=(await db.get("SELECT id FROM orders WHERE customer_id=$1 ORDER BY CASE WHEN status IN ('DELIVERED','CANCELLED') THEN 1 ELSE 0 END,created_at DESC LIMIT 1",actor.id))?.id;
    if(!orderId)fail(400,'ORDER_REQUIRED','Provide an order_id');
    await orders.visible(actor,await orders.get(orderId));
    if(!config.aiApiKey){
      const row=await orders.get(orderId);await orders.visible(actor,row);
      const names=toolNames.slice(),results=await executeTools(names,toolImplementations(db,row,config));
      return supportResponse({orderId,question:input.question,results,toolsUsed:names,mode:'local-tool-router',fallbackReason:'provider_not_configured'});
    }
    const state={names:[],results:null,requiredNames:[]};
    try{
      const cycle=await modelToolCycle(input.question,config,async()=>{
        // Recheck ownership after the provider request; the model cannot choose another order.
        const row=await orders.get(orderId);await orders.visible(actor,row);
        return toolImplementations(db,row,config);
      },state);
      return supportResponse({orderId,question:input.question,results:cycle.results,toolsUsed:cycle.names,mode:'llm-tool-router'});
    }catch(error){
      if(!(error instanceof ProviderError))throw error;
      let names=state.names,results=state.results;
      if(!results){
        const row=await orders.get(orderId);await orders.visible(actor,row);
        names=toolNames.slice();
        results=await executeTools(names,toolImplementations(db,row,config));
      }else{
        const missing=(state.requiredNames||[]).filter(name=>!names.includes(name));
        if(missing.length){
          const row=await orders.get(orderId);await orders.visible(actor,row);
          const additional=await executeTools(missing,toolImplementations(db,row,config));
          results={...results,...additional};
          names=[...names,...missing];
        }
      }
      return supportResponse({
        orderId,question:input.question,results,toolsUsed:names,
        mode:'local-tool-router',fallbackReason:error.reason
      });
    }
  }
  return {ask};
}
