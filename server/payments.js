import crypto from 'node:crypto';
import db from './db.js';
import {applyFailedPaystackPayment,applyVerifiedPaystackPayment} from './payment-rpc.js';
import {notifyPermissionUsers} from './support-notifications.js';
import {formatKobo} from '../shared/money.js';
import {logger} from './logger.js';

export function reference(prefix='PAY'){return `${prefix}-${new Date().toISOString().slice(0,10).replaceAll('-','')}-${crypto.randomBytes(8).toString('hex').toUpperCase()}`;}

const PAYSTACK_API='https://api.paystack.co';
const PAYSTACK_TIMEOUT_MS=10_000;

function paystackSecret(){
  const secret=String(process.env.PAYSTACK_SECRET_KEY||'').trim();
  if(!paymentsAvailable())throw Object.assign(new Error('Online payments are temporarily unavailable. Please try again later.'),{status:503});
  return secret;
}

export function paymentsAvailable(env=process.env){
  const mode=String(env.PAYSTACK_MODE||'test').trim().toLowerCase();
  const enabled=String(env.PAYMENTS_ENABLED||'true').trim().toLowerCase();
  return enabled==='true'&&['test','live'].includes(mode)&&
    String(env.PAYSTACK_SECRET_KEY||'').startsWith(`sk_${mode}_`);
}

export async function paystackRequest(path,{method='GET',body}={}){
  const response=await fetch(`${PAYSTACK_API}${path}`,{
    method,
    headers:{Authorization:`Bearer ${paystackSecret()}`,'Content-Type':'application/json'},
    ...(body===undefined?{}:{body:JSON.stringify(body)}),
    signal:AbortSignal.timeout(PAYSTACK_TIMEOUT_MS),
  });
  const payload=await response.json().catch(()=>({}));
  if(!response.ok||payload.status!==true){
    const error=Object.assign(new Error(response.status>=500?'Paystack is temporarily unavailable.':'Paystack could not complete the request.'),{status:502});
    error.providerStatus=response.status;
    throw error;
  }
  return payload.data;
}

export async function settleVerifiedPayment(payment,providerData,actor=null,rawPayload){
  if(!payment?.id||!providerData)throw Object.assign(new Error('Payment details are required.'),{status:400});
  const outcome=await applyVerifiedPaystackPayment({paymentId:payment.id,providerData,rawPayload,actor});
  // Tell staff once, on the first settlement only (Paystack retries webhooks).
  // Best effort: the payment is already committed, so a notification failure
  // must never turn a successful settlement into an error.
  if(outcome&&outcome.duplicate===false)await notifyStaffOfPayment(payment.id,outcome.status).catch(error=>logger.warn('payments.staff_notify_failed',{error}));
  return outcome;
}

async function notifyStaffOfPayment(paymentId,status){
  const p=await db.prepare(`SELECT p.reference,p.amount,p.delivery_id,p.waybill_id,p.market_run_id,p.investment_application_id,
    d.reference delivery_ref,w.reference waybill_ref,m.reference market_ref,a.reference application_ref
    FROM payments p LEFT JOIN deliveries d ON d.id=p.delivery_id LEFT JOIN waybills w ON w.id=p.waybill_id
    LEFT JOIN market_runs m ON m.id=p.market_run_id LEFT JOIN investment_applications a ON a.id=p.investment_application_id
    WHERE p.id=?`).get(paymentId);
  if(!p)return;
  const subject=p.market_ref?`Market Run ${p.market_ref}`:p.delivery_ref?`delivery ${p.delivery_ref}`:p.waybill_ref?`waybill ${p.waybill_ref}`:p.application_ref?`investment ${p.application_ref}`:'a service';
  const review=status==='under_review';
  const title=review?'Payment needs review':'Payment received';
  const message=`${formatKobo(p.amount)} ${review?'received and held for review':'confirmed'} for ${subject} (${p.reference}).`;
  await notifyPermissionUsers('finance.read',title,message,'payment',paymentId);
  if(p.market_run_id&&!review)await notifyPermissionUsers('market_runs.manage','Market Run paid · ready to shop',`${p.market_ref} is paid (${formatKobo(p.amount)}). Assign an agent and start shopping.`,'market_run',p.market_run_id);
}

export async function initializePaystackPayment({payment,email,callbackUrl}){
  const amount=Number(payment?.amount);
  const address=String(email||'').trim().toLowerCase();
  if(!payment?.id||!payment?.reference||!Number.isSafeInteger(amount)||amount<=0)throw Object.assign(new Error('The payment amount is invalid.'),{status:400});
  if(!/^\S+@\S+\.\S+$/.test(address))throw Object.assign(new Error('A valid customer email is required for online payment.'),{status:400});
  const data=await paystackRequest('/transaction/initialize',{method:'POST',body:{email:address,amount,currency:'NGN',reference:payment.reference,callback_url:callbackUrl,metadata:{payment_id:payment.id,service_type:payment.service_type||'logistics'}}});
  if(!data?.authorization_url||data.reference!==payment.reference)throw Object.assign(new Error('Payment provider returned an invalid checkout response.'),{status:502});
  await db.prepare("UPDATE public.payments SET status=CASE WHEN status='pending' THEN 'initiated' ELSE status END,provider_ref=COALESCE(provider_ref,?),authorization_url=?,access_code=?,updated_at=now() WHERE id=? AND status IN ('pending','initiated','successful','under_review')")
    .run(data.reference,data.authorization_url,data.access_code||null,payment.id);
  return data;
}

export async function verifyPaystackPayment(providerReference){
  const result=await paystackRequest(`/transaction/verify/${encodeURIComponent(String(providerReference||''))}`);
  const actualReference=String(result?.reference||'');
  if(actualReference!==String(providerReference))throw Object.assign(new Error('Payment provider returned a different reference.'),{status:409});
  const payment=await db.prepare('SELECT * FROM public.payments WHERE reference=? OR provider_ref=?').get(providerReference,providerReference);
  if(!payment)throw Object.assign(new Error('Payment reference not found.'),{status:404});
  const status=String(result?.status||'').toLowerCase();
  if(status==='success'){
    const outcome=await settleVerifiedPayment(payment,result,null,JSON.stringify(result));
    return {paymentId:payment.id,reference:payment.reference,amount:payment.amount,currency:'NGN',status:outcome.status|| (outcome.underReview?'under_review':'successful'),duplicate:!!outcome.duplicate};
  }
  if(['failed','abandoned'].includes(status)){
    const outcome=await applyFailedPaystackPayment({paymentId:payment.id,providerData:result,rawPayload:JSON.stringify(result)});
    return {paymentId:payment.id,reference:payment.reference,amount:payment.amount,currency:'NGN',status:outcome.status||'failed',duplicate:!!outcome.duplicate};
  }
  return {paymentId:payment.id,reference:payment.reference,amount:payment.amount,currency:'NGN',status:payment.status==='under_review'?'under_review':status==='pending'?'pending':payment.status};
}

export async function refundPaystackPayment({providerReference,amount,customerNote,merchantNote}={}){
  const referenceValue=String(providerReference||'').trim();
  const refundAmount=Number(amount);
  if(!referenceValue||referenceValue.length>200||!Number.isSafeInteger(refundAmount)||refundAmount<=0){
    throw Object.assign(new Error('The refund details are invalid.'),{status:400});
  }
  return paystackRequest('/refund',{method:'POST',body:{transaction:referenceValue,amount:refundAmount,currency:'NGN',...(customerNote?{customer_note:String(customerNote).slice(0,200)}:{}),...(merchantNote?{merchant_note:String(merchantNote).slice(0,200)}:{})}});
}

export function verifyPaystackSignature(rawBody,signature){
  const secret=String(process.env.PAYSTACK_SECRET_KEY||'').trim();
  const value=String(signature||'').trim();
  if(!secret||!value||!/^[a-f0-9]{128}$/i.test(value)||!Buffer.isBuffer(rawBody))return false;
  const supplied=Buffer.from(value,'hex');
  const expected=crypto.createHmac('sha512',secret).update(rawBody).digest();
  return crypto.timingSafeEqual(expected,supplied);
}

export function verifyPaystackWebhook(rawBody,{modern,legacy}={},now=Date.now()){
  if(!Buffer.isBuffer(rawBody))return false;
  const header=String(modern||'').trim();
  const secret=String(process.env.PAYSTACK_WEBHOOK_SECRET||'').trim();
  // Without a configured signing secret (or a modern header) the legacy
  // secret-key HMAC is the only check we can perform; it still authenticates.
  if(!header||!secret.startsWith('whsec_'))return verifyPaystackSignature(rawBody,legacy);
  return verifyModernSignature(rawBody,header,secret,now)||verifyPaystackSignature(rawBody,legacy);
}

function verifyModernSignature(rawBody,header,secret,now){
  const parts=header.split(',').map(part=>part.trim());
  const times=parts.filter(part=>part.startsWith('t='));
  if(times.length!==1||!/^t=\d{10,}$/.test(times[0]))return false;
  const timestamp=Number(times[0].slice(2));
  if(!Number.isSafeInteger(timestamp)||Math.abs(Math.floor(now/1000)-timestamp)>300)return false;
  const expected=crypto.createHmac('sha512',secret).update(String(timestamp)).update('.').update(rawBody).digest();
  return parts.some(part=>{
    const match=/^v1=whk_[A-Za-z0-9_-]+:([a-f0-9]{128})$/.exec(part);
    return match&&crypto.timingSafeEqual(expected,Buffer.from(match[1],'hex'));
  });
}
