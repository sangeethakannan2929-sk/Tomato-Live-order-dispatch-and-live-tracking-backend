import express from 'express';
import swaggerUi from 'swagger-ui-express';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { openDb } from './db.js';
import { createAuth } from './auth.js';
import { createOrders,orderJson } from './orders.js';
import { createDispatch } from './dispatch.js';
import { createPayments } from './payments.js';
import { createTracking } from './tracking.js';
import { createSupport,classifyDelay } from './support.js';
import { createEval } from './eval.js';
import { updateLocation,riderLoad } from './geo.js';
import { openapi } from './openapi.js';
import { coords,errorHandler,fail,parse,rateLimit } from './http.js';

export function createSystem(config){
  if(typeof config.jwtSecret!=='string'||config.jwtSecret.length<32)throw new Error('Set JWT_SECRET (32+ chars) in .env');
  if(!config.webhookSecret)throw new Error('Set WEBHOOK_SECRET in .env');
  if(!Number.isFinite(config.radiusKm)||config.radiusKm<=0||config.radiusKm>100)throw new Error('DISPATCH_RADIUS_KM must be 0–100');
  const db=openDb(config.dbPath);
  const auth=createAuth(db,config);
  const orders=createOrders(db,auth);
  const dispatch=createDispatch(db,config,auth,orders);
  const payments=createPayments(db,config,orders,auth);
  const tracking=createTracking(db,config,orders);
  const support=createSupport(db,config,orders);
  const evaluation=createEval(db,auth,config);
  const corsOrigins=new Set((config.corsOrigins||[]).map(value=>{
    let url;
    try{url=new URL(value);}catch{throw new Error('CORS_ORIGINS must contain valid HTTP(S) origins');}
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname!=='/'||url.search||url.hash)
      throw new Error('CORS_ORIGINS must contain valid HTTP(S) origins without paths');
    return url.origin;
  }));
  const app=express();app.disable('x-powered-by');
  app.use((req,res,next)=>{
    res.set({'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'});
    if(req.path.startsWith('/api/'))res.set('Cache-Control','no-store');
    next();
  });
  app.use('/api',(req,res,next)=>{
    const origin=req.get('Origin');
    if(origin){
      res.vary('Origin');
      let requestOrigin;
      try{requestOrigin=new URL(origin).origin;}catch{}
      if(!requestOrigin||!corsOrigins.has(requestOrigin))return req.method==='OPTIONS'?res.sendStatus(403):next();
      res.set({
        'Access-Control-Allow-Origin':requestOrigin,
        'Access-Control-Allow-Methods':'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers':'Authorization,Content-Type,Idempotency-Key,X-Signature',
        'Access-Control-Max-Age':'600'
      });
    }
    if(req.method==='OPTIONS')return origin?res.sendStatus(204):next();
    next();
  });
  app.get('/healthz',(req,res)=>{db.get('SELECT 1 ok');res.json({ok:true});});
  app.get('/api/openapi.json',(req,res)=>res.json(openapi));
  app.use('/docs',swaggerUi.serve,swaggerUi.setup(openapi,{customSiteTitle:'Tomato API',swaggerOptions:{persistAuthorization:false}}));
  // This exact route must run BEFORE express.json() so signature verification
  // sees the unchanged original bytes.
  app.post('/api/payments/webhook',rateLimit({limit:12000,windowMs:60000,key:req=>req.ip}),
    express.raw({type:'application/json',limit:'64kb',inflate:false}),(req,res)=>res.json(payments.handle(req.body,req.get('X-Signature'))));
  app.use(express.json({limit:'128kb'}));
  const authLimiter=rateLimit({limit:60,windowMs:60000,key:req=>req.ip});
  const evalLimiter=rateLimit({limit:50,windowMs:60000,key:req=>req.ip});
  app.post('/api/auth/register',authLimiter,(req,res)=>res.status(201).json(auth.register(req.body)));
  app.post('/api/auth/login',authLimiter,(req,res)=>res.json(auth.login(req.body)));
  app.post('/api/eval/actors',evalLimiter,(req,res)=>res.json(evaluation.actors(req.body)));
  app.post('/api/demo/session',evalLimiter,(req,res)=>res.json(evaluation.demo()));
  app.use('/api',auth.authenticate,rateLimit({limit:1200,windowMs:60000,key:req=>req.actor.id}));
  app.get('/api/me',(req,res)=>res.json({...req.actor,...(req.actor.role==='rider'?{capacity:db.get('SELECT capacity FROM riders WHERE id=?',req.actor.id).capacity}:{})}));
  app.get('/api/restaurants',(req,res)=>res.json({restaurants:db.all("SELECT id,name,lat,lng FROM actors WHERE role='restaurant' ORDER BY name LIMIT 1000")}));
  app.post('/api/orders',(req,res)=>{
    const result=orders.create(req.actor,req.body,req.get('Idempotency-Key'));
    res.status(result.replayed?200:201).set('Idempotency-Replayed',String(result.replayed)).json(result.order);
  });
  app.get('/api/orders',(req,res)=>res.json({orders:orders.list(req.actor)}));
  app.get('/api/orders/:id',(req,res)=>{
    const row=orders.get(req.params.id);orders.visible(req.actor,row);
    res.json({...orderJson(row),...tracking.snapshot(row)});
  });
  app.post('/api/orders/:id/status',(req,res)=>res.json(orders.change(req.actor,req.params.id,req.body)));
  app.post('/api/orders/:id/mock-pay',(req,res)=>res.json(payments.mock(req.actor,req.params.id)));
  app.get('/api/orders/:id/track',tracking.subscribe);
  app.post('/api/riders/:id/location',(req,res)=>{
    auth.ownRider(req.actor,req.params.id);
    const payload=parse(coords,{lat:req.body?.lat??req.body?.latitude,lng:req.body?.lng??req.body?.longitude});
    const now=Date.now();
    if(!db.tx(()=>updateLocation(db,req.params.id,payload,now)))fail(404,'RIDER_NOT_FOUND','Rider not found');
    res.json({id:req.params.id,lat:payload.lat,lng:payload.lng,online:true,last_seen:new Date(now).toISOString()});
  });
  app.get('/api/riders/:id/offers',(req,res)=>res.json({offers:dispatch.offers(req.actor,req.params.id)}));
  app.post('/api/riders/:id/offers/:offerId/accept',(req,res)=>res.json(dispatch.accept(req.actor,req.params.id,req.params.offerId)));
  app.post('/api/support/ask',rateLimit({limit:30,windowMs:60000,key:req=>req.actor.id}),async(req,res)=>res.json(await support.ask(req.actor,req.body)));
  app.post('/api/admin/actors',(req,res)=>{auth.requireRole(req.actor,'admin');res.status(201).json(auth.register(req.body,true));});
  app.get('/api/admin/overview',(req,res)=>{
    auth.requireRole(req.actor,'admin');
    const now=Date.now();
    const counts=Object.fromEntries(db.all('SELECT status,COUNT(*) n FROM orders GROUP BY status').map(r=>[r.status,r.n]));
    const riderRows=db.all('SELECT r.*,a.name FROM riders r JOIN actors a ON a.id=r.id');
    const riders=riderRows.map(r=>({id:r.id,name:r.name,capacity:r.capacity,lat:r.lat,lng:r.lng,online:r.last_seen!=null&&r.last_seen>now-config.offlineMs,...riderLoad(db,r.id,now)}));
    const recent=db.all('SELECT * FROM orders ORDER BY created_at DESC LIMIT 100');
    const avg=db.get('SELECT AVG(assigned_at-ready_at) ms FROM orders WHERE assigned_at IS NOT NULL AND ready_at IS NOT NULL').ms;
    res.json({counts,total_orders:Object.values(counts).reduce((a,b)=>a+b,0),online_riders:riders.filter(r=>r.online).length,
      pending_dispatch:db.get('SELECT COUNT(*) n FROM jobs').n,avg_dispatch_seconds:avg===null?null:Math.round(avg/100)/10,
      riders,orders:recent.map(r=>({...orderJson(r),delay:classifyDelay(db,r,config,now)}))});
  });
  app.use('/api',(req,res)=>fail(404,'NOT_FOUND','API route not found'));
  const dist=fileURLToPath(new URL('../frontend/dist/',import.meta.url));
  if(existsSync(join(dist,'index.html'))){
    app.use(express.static(dist,{index:false,maxAge:'1h'}));
    app.get(/.*/,(req,res)=>res.sendFile(join(dist,'index.html')));
  }else app.get('/',(req,res)=>res.type('text').send('Tomato API is running. Open /docs or run npm run build for the frontend.'));
  app.use((req,res)=>fail(404,'NOT_FOUND','Route not found'));
  app.use(errorHandler);
  dispatch.start();
  return {app,db,auth,orders,dispatch,tracking,support,close(){dispatch.stop();tracking.close();db.close();}};
}
