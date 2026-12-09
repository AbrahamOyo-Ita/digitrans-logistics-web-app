import crypto from 'node:crypto';
import db from './db.js';

const digest=value=>crypto.createHash('sha256').update(String(value||'unknown')).digest('hex');

export function rateLimitKey(scope,rawKey){return digest(`${scope}|${rawKey}`);}

export function distributedRateLimit({name,windowMs,limit,keyGenerator,message}){
  const windowSeconds=Math.max(1,Math.ceil(Number(windowMs)/1000));
  if(!Number.isSafeInteger(limit)||limit<1)throw new TypeError('A positive rate limit is required.');
  // Every limiter shares one counter table, so keys must be namespaced per
  // limiter; otherwise e.g. tracking lookups would consume the contact quota.
  const scope=String(name||`${windowSeconds}s:${limit}`);
  return async(req,res,next)=>{
    try{
      const rawKey=keyGenerator?.(req)||req.ip||'unknown';
      const row=await db.prepare('SELECT * FROM public.consume_request_rate_limit(?,?,?)').get(rateLimitKey(scope,rawKey),windowSeconds,limit);
      const reset=Math.ceil(new Date(row.reset_at).getTime()/1000);
      res.setHeader('RateLimit-Limit',String(limit));
      res.setHeader('RateLimit-Remaining',String(Number(row.remaining)||0));
      res.setHeader('RateLimit-Reset',String(reset));
      if(!row.allowed)return res.status(429).json(message);
      return next();
    }catch(error){
      error.status=503;
      return next(error);
    }
  };
}
