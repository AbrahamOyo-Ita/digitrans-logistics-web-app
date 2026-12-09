import crypto from 'node:crypto';
import db from './db.js';
import {logger} from './logger.js';
import {normalizePhoneNumber} from './phone.js';

// PRD 16: time-critical events also go out by SMS (or WhatsApp) through Termii.
// Messages are queued in the same transaction as the in-app notification and
// sent by a drain that retries with backoff, so a provider outage never blocks a booking.

// In-app notification titles that also send an SMS. Keep this short: SMS costs money.
export const SMS_NOTIFICATION_TITLES=new Set([
  'New delivery assignment',
  'Rider accepted your delivery',
  'Delivery completed',
  'Delivery request received',
  'Approve Market Run price change',
  'Market Run paid · ready to shop',
  'Withdrawal paid',
]);
const MAX_ATTEMPTS=5;

export function smsConfig(env=process.env){
  const apiKey=String(env.TERMII_API_KEY||'').trim(),senderId=String(env.TERMII_SENDER_ID||'').trim();
  const channel=String(env.TERMII_CHANNEL||'dnd').trim().toLowerCase();
  const baseUrl=String(env.TERMII_BASE_URL||'https://api.ng.termii.com').trim().replace(/\/+$/,'');
  const enabled=String(env.SMS_ENABLED||'').trim().toLowerCase()==='true';
  return {enabled:enabled&&Boolean(apiKey&&senderId),apiKey,senderId,channel:['dnd','generic','whatsapp'].includes(channel)?channel:'dnd',baseUrl};
}

/** Termii expects international digits without the plus sign, e.g. 2348031234567. */
export function smsRecipient(phone){
  const normalized=normalizePhoneNumber(phone);
  return normalized?normalized.replace(/^\+/,''):'';
}

export function smsText(title,message){
  const text=`DigiTrans: ${title}. ${message}`.replace(/\s+/g,' ').trim();
  return text.length>320?`${text.slice(0,317)}...`:text;
}

/** Queues an SMS for a notification. Call inside the notification's transaction. */
export async function queueNotificationSms({userId,notificationId,title,message}){
  if(!SMS_NOTIFICATION_TITLES.has(title))return false;
  const user=await db.prepare('SELECT phone FROM public.users WHERE id=?').get(userId);
  const to=smsRecipient(user?.phone);
  if(!to)return false;
  await db.prepare('INSERT INTO public.sms_outbox (id,user_id,notification_id,phone,message) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING').run(crypto.randomUUID(),userId,notificationId,to,smsText(title,message));
  return true;
}

export async function sendTermiiSms({to,message},{config=smsConfig(),fetchImpl=fetch}={}){
  const response=await fetchImpl(`${config.baseUrl}/api/sms/send`,{
    method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({api_key:config.apiKey,to,from:config.senderId,sms:message,type:'plain',channel:config.channel}),
    signal:AbortSignal.timeout(10_000),
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok||!(data.message_id||data.messageId))throw Object.assign(new Error(String(data.message||`Termii returned ${response.status}`).slice(0,200)),{status:response.status});
  return String(data.message_id||data.messageId);
}

export async function processSmsOutbox({limit=20,config=smsConfig(),fetchImpl=fetch}={}){
  if(!config.enabled)return {processed:0,sent:0,failed:0,configured:false};
  const rows=await db.transaction(async()=>{
    const pending=await db.prepare(`SELECT id FROM public.sms_outbox WHERE status IN ('pending','failed') AND next_attempt_at<=now() ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT ?`).all(Math.min(100,Math.max(1,limit)));
    const claimed=[];
    for(const item of pending){const row=await db.prepare("UPDATE public.sms_outbox SET status='processing',attempts=attempts+1 WHERE id=? RETURNING *").get(item.id);if(row)claimed.push(row);}
    return claimed;
  })();
  let sent=0,failed=0;
  for(const row of rows){
    try{
      const reference=await sendTermiiSms({to:row.phone,message:row.message},{config,fetchImpl});
      await db.prepare("UPDATE public.sms_outbox SET status='sent',provider_reference=?,sent_at=now(),last_error=NULL WHERE id=?").run(reference.slice(0,200),row.id);
      sent++;
    }catch(error){
      const giveUp=Number(row.attempts)>=MAX_ATTEMPTS;
      await db.prepare("UPDATE public.sms_outbox SET status=?,last_error=?,next_attempt_at=now()+make_interval(secs=>?) WHERE id=?").run(giveUp?'abandoned':'failed',String(error.message||'SMS failure').slice(0,300),Math.min(3600,30*2**Math.min(6,Number(row.attempts||0))),row.id);
      logger.warn('sms.send_failed',{outboxId:row.id,status:error?.status||null});
      failed++;
    }
  }
  return {processed:rows.length,sent,failed,configured:true};
}

export async function flushSmsOutboxBestEffort({timeoutMs=1500}={}){
  if(!smsConfig().enabled)return null;
  let timer;
  try{
    return await Promise.race([
      processSmsOutbox({limit:5}).catch(error=>{logger.warn('sms.inline_drain_failed',{error});return null;}),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(null),timeoutMs);}),
    ]);
  }finally{clearTimeout(timer);}
}
