import { z } from 'zod';
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message); this.status=status; this.code=code; this.details=details;
  }
}
export function fail(status,code,message,details) { throw new ApiError(status,code,message,details); }
export function parse(schema,value) {
  const result=schema.safeParse(value);
  if (!result.success) fail(400,'INVALID_INPUT','Request validation failed',result.error.issues.map(({path,message})=>({path:path.join('.'),message})));
  return result.data;
}
export const coords = z.object({lat:z.number().finite().min(-90).max(90),lng:z.number().finite().min(-180).max(180)});
export const idSchema=z.string().trim().min(1).max(150);
export const money=z.number().finite().positive().max(10000000).refine(n=>Math.abs(n*100-Math.round(n*100))<1e-5,'Use up to two decimal places');
export const cents = n => Math.round(n*100);
export function errorHandler(err,req,res,next) {
  if(res.headersSent) return next(err);
  if(err instanceof ApiError) return res.status(err.status).json({error:{code:err.code,message:err.message,...(err.details?{details:err.details}:{})}});
  if(err.type==='entity.parse.failed') return res.status(400).json({error:{code:'INVALID_JSON',message:'Malformed JSON'}});
  if(err.type==='entity.too.large') return res.status(413).json({error:{code:'PAYLOAD_TOO_LARGE',message:'Request body is too large'}});
  console.error('Unhandled API error:',err);
  res.status(500).json({error:{code:'INTERNAL_ERROR',message:'Unexpected server error'}});
}
export function rateLimit({limit,windowMs,key}) {
  const buckets=new Map();
  let cleanup=Date.now();
  return (req,res,next)=>{
    const now=Date.now();
    if(now-cleanup>windowMs){for(const [k,b] of buckets) if(b.end<=now) buckets.delete(k);cleanup=now;}
    const k=key(req);
    let b=buckets.get(k);
    if(!b||b.end<=now){b={count:0,end:now+windowMs};buckets.set(k,b);}
    if(++b.count>limit){res.set('Retry-After',String(Math.ceil((b.end-now)/1000)));return next(new ApiError(429,'RATE_LIMITED','Too many requests; retry shortly'));}
    next();
  };
}
