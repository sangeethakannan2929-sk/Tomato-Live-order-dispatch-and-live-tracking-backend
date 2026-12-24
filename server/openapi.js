const ref=name=>({$ref:'#/components/schemas/'+name});
const json=schema=>({'application/json':{schema}});
const response=(description,schema)=>({description,...(schema?{content:json(schema)}:{})});
const body=(schema,required=true)=>({required,content:json(schema)});
const pathId=name=>({name,in:'path',required:true,schema:{type:'string'}});
const bearer=[{bearerAuth:[]}];
const errors=Object.fromEntries([400,401,403,404,409,422,429,500].map(n=>[n,response('API error',ref('Error'))]));
const op=(summary,{tags=['Orders'],publicRoute=false,parameters=[],request,responses={200:response('Success')},description}={})=>({
  summary,tags,security:publicRoute?[]:bearer,...(description?{description}:{}),...(parameters.length?{parameters}:{}),...(request?{requestBody:body(request)}:{}),responses:{...responses,...errors}
});
const coords=ref('Coordinates');
const actor=ref('Actor');
const order=ref('Order');
const offer=ref('Offer');
export const openapi={
  openapi:'3.0.3',info:{title:'Tomato Delivery API',version:'1.0.0',description:'Durable asynchronous rider dispatch, signed mock payments, live SSE tracking and grounded support.'},
  servers:[{url:'/'}],
  components:{
    securitySchemes:{bearerAuth:{type:'http',scheme:'bearer',bearerFormat:'JWT'}},
    schemas:{
      Coordinates:{type:'object',required:['lat','lng'],properties:{lat:{type:'number',minimum:-90,maximum:90,example:13.0067},lng:{type:'number',minimum:-180,maximum:180,example:80.2206}}},
      Error:{type:'object',required:['error'],properties:{error:{type:'object',required:['code','message'],properties:{code:{type:'string'},message:{type:'string'},details:{type:'array',items:{type:'object'}}}}}},
      Actor:{type:'object',required:['id','token'],properties:{id:{type:'string'},token:{type:'string'},role:{type:'string',enum:['customer','restaurant','rider','admin']},name:{type:'string'},capacity:{type:'integer'}}},
      Credentials:{type:'object',required:['email','password'],properties:{email:{type:'string',format:'email'},password:{type:'string',minLength:8}}},
      OrderInput:{type:'object',required:['restaurant_id'],properties:{restaurant_id:{type:'string'},total:{type:'number',example:249,description:'Mock provider total in currency units; required if priced items not supplied.'},pickup:coords,dropoff:coords,items:{type:'array',items:{type:'object',properties:{id:{type:'string'},name:{type:'string',example:'Rice bowl'},quantity:{type:'integer',example:1},price:{type:'number',example:249}}}}}},
      Order:{type:'object',required:['id','status','total'],properties:{id:{type:'string'},status:{type:'string',enum:['PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED']},total:{type:'number'},payment_status:{type:'string',enum:['PENDING','PAID']},rider_id:{type:'string',nullable:true},restaurant_id:{type:'string'},customer_id:{type:'string'},pickup:coords,dropoff:coords,created_at:{type:'string',format:'date-time'}}},
      Offer:{type:'object',required:['offer_id','order_id'],properties:{offer_id:{type:'string'},order_id:{type:'string'},expires_at:{type:'string',format:'date-time'}}},
      Tracking:{type:'object',properties:{type:{type:'string',example:'tracking'},order_id:{type:'string'},status:{type:'string'},rider_id:{type:'string',nullable:true},rider_location:{type:'object',nullable:true,properties:{lat:{type:'number'},lng:{type:'number'},online:{type:'boolean'},last_seen:{type:'string',format:'date-time'}}},eta_minutes:{type:'integer',nullable:true}}},
      Support:{type:'object',required:['answer','order_id','tools_used','mode','tool_results'],properties:{
        answer:{type:'string'},order_id:{type:'string'},status:{type:'string',nullable:true},
        payment_status:{type:'string',enum:['PENDING','PAID'],nullable:true},
        rider_location:{type:'object',nullable:true,properties:{lat:{type:'number'},lng:{type:'number'},online:{type:'boolean'},last_seen:{type:'string',format:'date-time'}}},
        delay_reason:{type:'string',nullable:true},delay:{type:'object',nullable:true},
        eta_minutes:{type:'integer',nullable:true},tools_used:{type:'array',items:{type:'string'}},
        mode:{type:'string',enum:['llm-tool-router','local-tool-router']},
        fallback_mode:{type:'string',enum:['deterministic']},fallback_reason:{type:'string'},
        tool_results:{type:'object'}
      }}
    }
  },
  paths:{
    '/healthz':{get:op('Health check',{publicRoute:true,tags:['System']})},
    '/api/auth/register':{post:op('Register a customer',{publicRoute:true,tags:['Auth'],request:{allOf:[ref('Credentials'),{type:'object',required:['name'],properties:{name:{type:'string'},location:coords}}]},responses:{201:response('Customer and token',actor)}})},
    '/api/auth/login':{post:op('Log in',{publicRoute:true,tags:['Auth'],request:ref('Credentials'),responses:{200:response('Actor and JWT',actor)}})},
    '/api/me':{get:op('Authenticated actor',{tags:['Auth']})},
    '/api/restaurants':{get:op('List restaurants',{tags:['Orders']})},
    '/api/eval/actors':{post:op('Create evaluation actors',{publicRoute:true,tags:['Evaluation'],description:'Requires ENABLE_EVAL=true. Tokens expire after 12 hours. Initial riders are online near the requested point.',request:{type:'object',required:['riders','restaurants','customers','near'],properties:{riders:{type:'integer',example:2},restaurants:{type:'integer',example:1},customers:{type:'integer',example:1},near:coords,rider_capacity:{type:'integer',example:2}}},responses:{200:response('Actor arrays',{type:'object',properties:{riders:{type:'array',items:actor},restaurants:{type:'array',items:actor},customers:{type:'array',items:actor}}})}})},
    '/api/demo/session':{post:op('Create isolated demo accounts',{publicRoute:true,tags:['Evaluation'],description:'Local development only with ENABLE_DEMO=true. Production exposes the session only under /sandbox/api/demo/session when ENABLE_DEMO_SANDBOX=true and DEMO_DATABASE_URL points to a separate database.'})},
    '/api/orders':{
      post:op('Place order (customer)',{parameters:[{name:'Idempotency-Key',in:'header',required:true,schema:{type:'string'}}],request:ref('OrderInput'),responses:{201:response('Created',order),200:response('Idempotent replay',order)},description:'Customer JWT. Payment is initially PENDING.'}),
      get:op('List orders visible to caller',{responses:{200:response('Order list',{type:'object',properties:{orders:{type:'array',items:order}}})}})
    },
    '/api/orders/{id}':{get:op('Read order',{parameters:[pathId('id')],responses:{200:response('Order',order)}})},
    '/api/orders/{id}/status':{post:op('Transition order status',{parameters:[pathId('id')],request:{type:'object',required:['status'],properties:{status:{type:'string',enum:['ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED']}}},responses:{200:response('Updated order',order)},description:'Restaurant accepts only after payment and marks READY. Assigned rider picks up and delivers. Customer can cancel PLACED/ACCEPTED; restaurant/admin can cancel before pickup.'})},
    '/api/orders/{id}/track':{get:op('Live tracking (SSE)',{tags:['Tracking'],parameters:[pathId('id')],description:'Bearer-authenticated stream. Initial and changed snapshots are default SSE message events; keep-alives are comments. Every data frame is JSON following Tracking schema. Use curl -N or fetch streaming.',responses:{200:{description:'text/event-stream',content:{'text/event-stream':{schema:{type:'string'},example:'data: {"type":"tracking","status":"PICKED_UP","eta_minutes":5}\n\n'}}}}})},
    '/api/riders/{id}/location':{post:op('Update rider location',{tags:['Riders'],parameters:[pathId('id')],request:coords,description:'Rider JWT must match id. Ping every five seconds; stale after 60 seconds.'})},
    '/api/riders/{id}/offers':{get:op('List unexpired rider offers',{tags:['Riders'],parameters:[pathId('id')],responses:{200:response('Offers',{type:'object',properties:{offers:{type:'array',items:offer}}})}})},
    '/api/riders/{id}/offers/{offerId}/accept':{post:op('Accept rider offer atomically',{tags:['Riders'],parameters:[pathId('id'),pathId('offerId')],description:'Expired or unavailable offers return 409; same accepted offer retry is safe.',responses:{200:response('Offer accepted',{type:'object',properties:{accepted:{type:'boolean'},order_id:{type:'string'},offer_id:{type:'string'},order}})}})},
    '/api/payments/webhook':{post:op('Verify signed payment webhook',{publicRoute:true,tags:['Payments'],parameters:[{name:'X-Signature',in:'header',required:true,schema:{type:'string'},description:'t=<unix seconds>,v1=<hex HMAC-SHA256(secret, timestamp + "." + raw request body)>'}],request:{type:'object',required:['id','type','data'],properties:{id:{type:'string'},type:{type:'string',enum:['payment.succeeded']},data:{type:'object',required:['order_id','amount'],properties:{order_id:{type:'string'},amount:{type:'number'}}}}},description:'Signature TTL 5 minutes; duplicate event ID returns 409 without changing state.'})},
    '/api/orders/{id}/mock-pay':{post:op('Pay through local mock provider',{tags:['Payments'],parameters:[pathId('id')],description:'Customer only; requires ENABLE_MOCK_PAYMENTS=true. Calls the same signature verification and ledger. Production keeps this flag false; the hosted demo enables it only on its isolated sandbox database.'})},
    '/api/support/ask':{post:op('Grounded order support',{tags:['Support'],request:{type:'object',required:['question'],properties:{order_id:{type:'string'},question:{type:'string',example:'Why is my order late?'}}},responses:{200:response('Grounded tool results',ref('Support'))}})},
    '/api/admin/overview':{get:op('Operations overview',{tags:['Admin']})},
    '/api/admin/actors':{post:op('Provision customer, restaurant or rider',{tags:['Admin'],request:{allOf:[ref('Credentials'),{type:'object',required:['name','role'],properties:{name:{type:'string'},role:{type:'string',enum:['customer','restaurant','rider']},location:coords,capacity:{type:'integer',example:2}}}]},responses:{201:response('Created',actor)}})}
  }
};
