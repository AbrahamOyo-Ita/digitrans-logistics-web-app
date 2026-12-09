import {formatKobo} from '../../../shared/money.js';

export class ApiError extends Error {
  constructor(message,status=500,details=null){super(message);this.status=status;this.details=details;}
}

const apiOrigin=String(import.meta.env.VITE_API_BASE_URL||'').trim().replace(/\/+$/,'');
const notifyConnection=event=>{if(typeof window!=='undefined')window.dispatchEvent(new Event(`digitrans:network-${event}`));};
export function apiUrl(path){
  if(/^https?:\/\//i.test(path))return path;
  const normalized=String(path||'').startsWith('/')?String(path):`/${path}`;
  return `${apiOrigin}/api${normalized}`;
}
export function mediaUrl(path){
  if(!path)return '';
  if(/^(https?:|data:|blob:)/i.test(path))return path;
  const normalized=String(path).startsWith('/')?String(path):`/${path}`;
  return `${apiOrigin}${normalized}`;
}

// When this tab last changed server state. Notifications created by the person's
// own action arrive right after it; the workspace adds those quietly.
export const SESSION_ENDED_EVENT='digitrans:session-ended';
let lastWrite=0;
export const lastWriteAt=()=>lastWrite;
export async function api(path,options={}){
  if(options.method&&String(options.method).toUpperCase()!=='GET')lastWrite=Date.now();
  // Background refreshes (polling) must not keep an idle administrator session alive.
  const {background,...fetchOptions}=options;
  const headers={...(options.body&&!(options.body instanceof FormData)?{'Content-Type':'application/json'}:{}),...(background?{'X-DigiTrans-Background':'1'}:{}),...(options.headers||{})};
  let res;
  try{
    res=await fetch(apiUrl(path),{credentials:'include',...fetchOptions,headers,body:options.body&&!(options.body instanceof FormData)?JSON.stringify(options.body):options.body});
  }catch(error){
    if(error?.name==='AbortError')throw new ApiError('The request took too long. Please try again.',504,{cause:'timeout'});
    notifyConnection('error');
    throw new ApiError('DigiTrans services are temporarily unavailable. Please try again shortly.',503,{cause:error?.name||'network_error'});
  }
  const contentType=String(res.headers.get('content-type')||'').toLowerCase();
  if(!contentType.includes('application/json')){
    notifyConnection('error');
    throw new ApiError('DigiTrans account services are not connected to this deployment yet. Please try again shortly.',502,{contentType});
  }
  let payload={};try{payload=await res.json();}catch{}
  if(res.status===401&&typeof window!=='undefined'&&!String(path).startsWith('/auth/'))window.dispatchEvent(new CustomEvent(SESSION_ENDED_EVENT,{detail:{reason:res.headers.get('x-session-ended')||'expired'}}));
  if(!res.ok)throw new ApiError(payload.error||'Something went wrong. Please try again.',res.status,payload.details||null);
  notifyConnection('restored');
  return payload;
}
let checkoutPending=false;
export async function startCheckout(serviceType,recordId){
  if(checkoutPending)throw new ApiError('Checkout is already opening. Please wait.',409);
  checkoutPending=true;
  try{
    const availability=await api('/payments/availability');
    if(!availability.available)throw new ApiError('Online payments are temporarily unavailable. Please try again later.',503);
    const checkout=await api('/payments/initiate',{method:'POST',body:{serviceType,recordId}});
    if(!checkout.authorizationUrl)throw new ApiError('The payment provider did not return a checkout link.',502);
    window.location.assign(checkout.authorizationUrl);
    window.setTimeout(()=>{checkoutPending=false;},15000);
    return checkout;
  }catch(error){checkoutPending=false;throw error;}
}
export async function upload(path,file,fields={},fileField='file'){
  const form=new FormData();for(const [k,v] of Object.entries(fields))form.append(k,String(v));form.append(fileField,file);
  let res;try{res=await fetch(apiUrl(path),{method:'POST',credentials:'include',body:form});}catch(error){notifyConnection('error');throw new ApiError('DigiTrans upload services are temporarily unavailable. Please try again shortly.',503,{cause:error?.name||'network_error'});}
  const contentType=String(res.headers.get('content-type')||'').toLowerCase();
  if(!contentType.includes('application/json')){notifyConnection('error');throw new ApiError('DigiTrans upload services are not connected to this deployment yet.',502,{contentType});}
  let payload={};try{payload=await res.json();}catch{}
  if(!res.ok)throw new ApiError(payload.error||'Upload failed.',res.status);notifyConnection('restored');return payload;
}
export const money=(value,opts={})=>formatKobo(value,opts);
export const date=(value,opts={})=>value?new Intl.DateTimeFormat('en-NG',{day:'numeric',month:'short',year:'numeric',...opts}).format(new Date(value)):'-';
export const time=(value)=>value?new Intl.DateTimeFormat('en-NG',{hour:'numeric',minute:'2-digit'}).format(new Date(value)):'-';
export const statusLabel=(value='')=>value.replaceAll('_',' ').replace(/\b\w/g,c=>c.toUpperCase());
