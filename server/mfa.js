import {getSupabaseAdmin,readSupabaseConfig} from './supabase.js';
import {MFA_REQUIRED_ROLE_IDS} from '../shared/roles.js';

// Two-factor authentication (TOTP authenticator apps) for the Super Administrator
// and Finance Officer. Other staff positions sign in with their password only.
// Supabase Auth issues `aal2` sessions once a verified factor has been
// challenged, so the API trusts the JWT's `aal` claim, never client input.

const TIMEOUT_MS=10_000;

export function adminMfaRequired(env=process.env){
  // Recovery switch only: set ADMIN_MFA_REQUIRED=false to let administrators
  // without a factor sign in so they can enrol. Enrolled admins are always challenged.
  return String(env.ADMIN_MFA_REQUIRED??'true').trim().toLowerCase()!=='false';
}

export function verifiedTotpFactors(authUser){
  return (Array.isArray(authUser?.factors)?authUser.factors:[]).filter(factor=>factor?.factor_type==='totp'&&factor?.status==='verified');
}

/**
 * null for roles that do not use 2FA; otherwise 'verified', 'challenge_required'
 * (a factor exists but this session is only aal1) or 'enroll_required'.
 */
export function mfaStateFor(role,authUser,aal,env=process.env){
  if(!MFA_REQUIRED_ROLE_IDS.includes(role))return null;
  if(verifiedTotpFactors(authUser).length)return aal==='aal2'?'verified':'challenge_required';
  return adminMfaRequired(env)?'enroll_required':'verified';
}

async function gotrue(path,{method='POST',token,body}={},fetchImpl=fetch){
  const {url,serviceKey}=readSupabaseConfig();
  if(!token)throw Object.assign(new Error('Sign in again to continue.'),{status:401});
  let response;
  try{
    response=await fetchImpl(new URL(`/auth/v1${path}`,url),{
      method,
      headers:{apikey:serviceKey,Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
      ...(body===undefined?{}:{body:JSON.stringify(body)}),
      signal:AbortSignal.timeout(TIMEOUT_MS),
    });
  }catch{throw Object.assign(new Error('Two-factor authentication is temporarily unavailable.'),{status:503});}
  const data=await response.json().catch(()=>({}));
  if(!response.ok){
    const code=String(data?.error_code||data?.code||'');
    if(response.status===401||response.status===403)throw Object.assign(new Error('Sign in again to continue.'),{status:401,code});
    if(response.status===422||response.status===400)throw Object.assign(new Error('That code is incorrect or has expired. Enter the current 6-digit code.'),{status:400,code});
    if(response.status===429)throw Object.assign(new Error('Too many attempts. Please wait and try again.'),{status:429,code});
    throw Object.assign(new Error('Two-factor authentication is temporarily unavailable.'),{status:503,code});
  }
  return data;
}

async function listFactors(userId){
  const {data,error}=await getSupabaseAdmin().auth.admin.mfa.listFactors({userId});
  if(error)throw Object.assign(new Error('Two-factor authentication is temporarily unavailable.'),{status:503});
  return data?.factors||[];
}

async function deleteFactor(userId,factorId){
  const {error}=await getSupabaseAdmin().auth.admin.mfa.deleteFactor({userId,id:factorId});
  if(error)throw Object.assign(new Error('Two-factor authentication is temporarily unavailable.'),{status:503});
}

/** Starts TOTP enrolment; abandoned unverified factors are removed first. */
export async function startTotpEnrollment({userId,token},deps={}){
  const factors=await (deps.listFactors||listFactors)(userId);
  if(factors.some(factor=>factor.factor_type==='totp'&&factor.status==='verified'))throw Object.assign(new Error('Two-factor authentication is already set up for this account.'),{status:409});
  for(const factor of factors.filter(item=>item.status!=='verified'))await (deps.deleteFactor||deleteFactor)(userId,factor.id);
  const data=await gotrue('/factors',{token,body:{factor_type:'totp',friendly_name:`Authenticator ${new Date().toISOString().slice(0,16)}`,issuer:'DigiTrans Logistics'}},deps.fetch);
  if(!data?.id||!data?.totp?.qr_code||!data?.totp?.secret)throw Object.assign(new Error('Two-factor authentication is temporarily unavailable.'),{status:503});
  return {factorId:data.id,qrCode:qrImageSource(data.totp.qr_code),secret:data.totp.secret,uri:data.totp.uri||null};
}

/** Supabase returns raw SVG markup (older versions a data URL); always hand the client an <img> source. */
export function qrImageSource(value){
  const text=String(value||'').trim();
  if(text.startsWith('data:image/'))return text;
  if(!/^<svg[\s>]/i.test(text)&&!/^<\?xml/i.test(text))throw Object.assign(new Error('Two-factor authentication is temporarily unavailable.'),{status:503});
  return `data:image/svg+xml;base64,${Buffer.from(text,'utf8').toString('base64')}`;
}

/**
 * Challenges and verifies a TOTP code. Returns the new aal2 Supabase session and
 * whether this completed a first-time enrolment.
 */
export async function verifyTotpCode({userId,token,factorId,code},deps={}){
  const value=String(code||'').replace(/\s+/g,'');
  if(!/^\d{6}$/.test(value))throw Object.assign(new Error('Enter the 6-digit code from your authenticator app.'),{status:400});
  const factors=(await (deps.listFactors||listFactors)(userId)).filter(factor=>factor.factor_type==='totp');
  const requested=String(factorId||'');
  const factor=requested?factors.find(item=>item.id===requested):factors.find(item=>item.status==='verified');
  if(!factor)throw Object.assign(new Error('Set up two-factor authentication first.'),{status:400});
  const challenge=await gotrue(`/factors/${encodeURIComponent(factor.id)}/challenge`,{token},deps.fetch);
  if(!challenge?.id)throw Object.assign(new Error('Two-factor authentication is temporarily unavailable.'),{status:503});
  const session=await gotrue(`/factors/${encodeURIComponent(factor.id)}/verify`,{token,body:{challenge_id:challenge.id,code:value}},deps.fetch);
  if(!session?.access_token||!session?.refresh_token)throw Object.assign(new Error('Two-factor authentication is temporarily unavailable.'),{status:503});
  return {session,enrolled:factor.status!=='verified'};
}

/** Removes every factor (lost device). The caller must also revoke sessions. */
export async function resetMfaFactors(userId,deps={}){
  const factors=await (deps.listFactors||listFactors)(userId);
  for(const factor of factors)await (deps.deleteFactor||deleteFactor)(userId,factor.id);
  return factors.length;
}
