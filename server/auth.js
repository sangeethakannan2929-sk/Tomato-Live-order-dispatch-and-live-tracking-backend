import jwt from 'jsonwebtoken';
import { randomUUID, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { coords, fail, parse } from './http.js';
export const roles=['customer','restaurant','rider','admin'];
const credentials=z.object({email:z.email().max(250).transform(v=>v.toLowerCase()),password:z.string().min(8).max(128)});
const createSchema=credentials.extend({name:z.string().trim().min(1).max(100),role:z.enum(['customer','restaurant','rider']).default('customer'),location:coords.optional(),capacity:z.number().int().min(1).max(10).default(2)});
function hashPassword(password){const salt=randomBytes(16).toString('hex');return salt+':'+scryptSync(password,salt,64).toString('hex');}
function verifyPassword(password,stored){if(!stored)return false; const [salt,digest]=stored.split(':');const actual=scryptSync(password,salt,64);return timingSafeEqual(actual,Buffer.from(digest,'hex'));}
export async function createAuth(db,config) {
  const tokenFor=(actor)=>jwt.sign({role:actor.role},config.jwtSecret,{subject:actor.id,issuer:'tomato',audience:'tomato-api',expiresIn:'12h',algorithm:'HS256'});
  async function actorResponse(actor){
    const response={id:actor.id,role:actor.role,name:actor.name,token:tokenFor(actor)};
    if(actor.role==='rider')response.capacity=(await db.get('SELECT capacity FROM riders WHERE id=$1',actor.id)).capacity;
    return response;
  }
  async function addActor({role,name,email=null,password=null,location=null,capacity=2,online=false}){
    const actor={id:randomUUID(),role,name};
    if(email){
      const inserted=await db.run(
        'INSERT INTO actors(id,role,name,email,password_hash,lat,lng) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(email) DO NOTHING RETURNING id',
        actor.id,role,name,email,password?hashPassword(password):null,location?.lat??null,location?.lng??null
      );
      if(inserted.changes===0)fail(409,'EMAIL_EXISTS','Email already registered');
    }else{
      await db.run(
        'INSERT INTO actors(id,role,name,email,password_hash,lat,lng) VALUES($1,$2,$3,$4,$5,$6,$7)',
        actor.id,role,name,email,password?hashPassword(password):null,location?.lat??null,location?.lng??null
      );
    }
    if(role==='rider'){
      await db.run(
        'INSERT INTO riders(id,capacity,lat,lng,last_seen) VALUES($1,$2,$3,$4,$5)',
        actor.id,capacity,location?.lat??null,location?.lng??null,online?Date.now():null
      );
    }
    return actorResponse(actor);
  }
  async function authenticate(req,res,next){
    try{
      const header=req.get('Authorization')||'';
      if(!header.startsWith('Bearer ')) fail(401,'UNAUTHENTICATED','Provide a Bearer token');
      let decoded;
      try{decoded=jwt.verify(header.slice(7),config.jwtSecret,{algorithms:['HS256'],issuer:'tomato',audience:'tomato-api'});}catch{fail(401,'INVALID_TOKEN','Invalid or expired token');}
      const actor=await db.get('SELECT id,role,name FROM actors WHERE id=$1',decoded.sub);
      if(!actor||actor.role!==decoded.role) fail(401,'INVALID_TOKEN','Actor no longer valid');
      req.actor=actor;req.authExpiresAt=decoded.exp*1000;next();
    }catch(e){next(e);}
  }
  function requireRole(actor,...allowed){if(!allowed.includes(actor.role)) fail(403,'FORBIDDEN','This role cannot perform this action');}
  function ownRider(actor,id){requireRole(actor,'rider','admin');if(actor.role==='rider'&&actor.id!==id) fail(403,'FORBIDDEN','Cannot act for another rider');}
  async function register(body,byAdmin=false){
    const data=parse(createSchema,body);
    if(!byAdmin&&data.role!=='customer') fail(403,'FORBIDDEN','Only customers may self-register; contact admin for other roles');
    return db.tx(()=>addActor(data));
  }
  async function login(body){
    const data=parse(credentials,body);
    const actor=await db.get('SELECT * FROM actors WHERE email=$1',data.email);
    if(!actor||!verifyPassword(data.password,actor.password_hash)) fail(401,'BAD_CREDENTIALS','Invalid email or password');
    return actorResponse(actor);
  }
  if(config.adminEmail&&config.adminPassword){
    const email=config.adminEmail.toLowerCase();
    if(config.adminPassword.length<12)throw new Error('ADMIN_PASSWORD must be at least 12 characters');
    const existing=await db.get('SELECT role FROM actors WHERE email=$1',email);
    if(!existing)await db.tx(()=>addActor({role:'admin',name:'Operations Admin',email,password:config.adminPassword}));
    else if(existing.role!=='admin')throw new Error('Admin email already belongs to another role');
  }
  return {addActor,authenticate,requireRole,ownRider,register,login,tokenFor,actorResponse};
}
