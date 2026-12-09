import crypto from 'node:crypto';
import {getSessionCookieOptions} from './config.js';
import {ADMIN_ROLE_IDS} from '../shared/roles.js';
import {getSupabaseAdmin} from './supabase.js';

// PRD 4.3: every session ends 7 days after sign-in, and administrator sessions
// also end after 2 hours without activity. Both are enforced on the server with
// a signed, HTTP-only cookie; background polling never counts as activity.
export const SESSION_ABSOLUTE_MS=7*24*60*60*1000;
export const ADMIN_IDLE_MS=2*60*60*1000;
const TOUCH_EVERY_MS=60*1000;
export const SESSION_META_COOKIE='session_meta';
export const BACKGROUND_HEADER='x-digitrans-background';

function signingKey(env=process.env){
  const secret=String(env.SESSION_SIGNING_SECRET||env.SUPABASE_SERVICE_ROLE_KEY||'').trim();
  if(!secret)throw new Error('A server secret is required to sign session metadata.');
  return crypto.createHash('sha256').update(`digitrans-session-meta:${secret}`).digest();
}
const sign=(payload,env)=>crypto.createHmac('sha256',signingKey(env)).update(payload).digest('base64url');

export function encodeSessionMeta({start,seen},env=process.env){
  const payload=`${Math.floor(start)}.${Math.floor(seen)}`;
  return `${payload}.${sign(payload,env)}`;
}

export function decodeSessionMeta(value,env=process.env){
  const parts=String(value||'').split('.');
  if(parts.length!==3)return null;
  const payload=`${parts[0]}.${parts[1]}`,expected=Buffer.from(sign(payload,env)),given=Buffer.from(parts[2]);
  if(expected.length!==given.length||!crypto.timingSafeEqual(expected,given))return null;
  const start=Number(parts[0]),seen=Number(parts[1]);
  return Number.isSafeInteger(start)&&Number.isSafeInteger(seen)&&seen>=start?{start,seen}:null;
}

/** Reason the session must end, or null. */
export function sessionLimitReason({start,seen},role,now=Date.now()){
  if(now-start>SESSION_ABSOLUTE_MS)return 'absolute';
  if(ADMIN_ROLE_IDS.includes(role)&&now-seen>ADMIN_IDLE_MS)return 'idle';
  return null;
}

const metaCookieOptions=()=>({...getSessionCookieOptions(),path:'/api',maxAge:SESSION_ABSOLUTE_MS});
export function startSessionMeta(res,now=Date.now()){res.cookie(SESSION_META_COOKIE,encodeSessionMeta({start:now,seen:now}),metaCookieOptions());}
export function clearSessionMeta(res){res.clearCookie(SESSION_META_COOKIE,{...getSessionCookieOptions(),path:'/api'});}

function tokenRole(token){
  try{const claims=JSON.parse(Buffer.from(String(token).split('.')[1]||'','base64url').toString('utf8'));return claims?.app_metadata?.role||null;}
  catch{return null;}
}

export function enforceSessionLimits({now=()=>Date.now(),revoke=token=>getSupabaseAdmin().auth.admin.signOut(token,'local')}={}){
  return async (req,res,next)=>{
    const token=req.cookies?.session;
    if(!token)return next();
    const at=now(),meta=decodeSessionMeta(req.cookies?.[SESSION_META_COOKIE]);
    // Sessions created before this check existed start their clock now.
    if(!meta){startSessionMeta(res,at);return next();}
    const reason=sessionLimitReason(meta,tokenRole(token),at);
    if(reason){
      try{await revoke(token);}catch{}
      const options=getSessionCookieOptions();
      res.clearCookie('session',{...options,path:'/'});
      res.clearCookie('session_refresh',{...options,path:'/api'});
      clearSessionMeta(res);
      req.cookies.session='';req.cookies.session_refresh='';
      res.setHeader('X-Session-Ended',reason);
      return next();
    }
    const background=String(req.get?.(BACKGROUND_HEADER)||req.headers?.[BACKGROUND_HEADER]||'')==='1';
    if(!background&&at-meta.seen>TOUCH_EVERY_MS)res.cookie(SESSION_META_COOKIE,encodeSessionMeta({start:meta.start,seen:at}),metaCookieOptions());
    next();
  };
}
