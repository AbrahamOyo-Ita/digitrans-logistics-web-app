import crypto from 'node:crypto';
import db from './db.js';
import {paystackRequest,refundPaystackPayment,reference} from './payments.js';

const activeStatuses=['requested','pending','processing','processed','successful'];
const finalStatuses=['processed','successful','failed'];

export async function reserveRefund(payment,amount,reason){
  return db.transaction(async()=>{
    const locked=await db.prepare('SELECT id,amount,status FROM public.payments WHERE id=? FOR UPDATE').get(payment.id);
    if(locked?.status!=='successful')throw Object.assign(new Error('Only successful payments can be refunded.'),{status:409});
    const total=Number((await db.prepare('SELECT COALESCE(SUM(amount),0) total FROM public.refunds WHERE payment_id=? AND status=ANY(?::text[])').get(payment.id,activeStatuses)).total);
    if(amount+total>Number(locked.amount))throw Object.assign(new Error('The refund exceeds the remaining refundable amount.'),{status:409});
    const reservation={id:crypto.randomUUID(),reference:reference('REF'),amount};
    await db.prepare("INSERT INTO public.refunds(id,payment_id,reference,amount,reason,status) VALUES (?,?,?,?,?,'requested')")
      .run(reservation.id,payment.id,reservation.reference,amount,reason||null);
    return reservation;
  })();
}

export async function updateRefundFromProvider(refundId,providerData){
  const status=String(providerData?.status||'pending').toLowerCase();
  if(!['pending','processing','processed','successful','failed'].includes(status))throw Object.assign(new Error('Unexpected refund status from Paystack.'),{status:502});
  const rawAmount=providerData?.amount;
  const amount=typeof rawAmount==='number'?rawAmount:typeof rawAmount==='string'&&/^\d+$/.test(rawAmount)?Number(rawAmount):NaN;
  if(!Number.isSafeInteger(amount)||amount<=0||String(providerData?.currency||'NGN').toUpperCase()!=='NGN')throw Object.assign(new Error('Refund details do not match.'),{status:409});
  const providerId=providerData?.id==null?null:Number(providerData.id);
  if(providerId!==null&&!Number.isSafeInteger(providerId))throw Object.assign(new Error('Invalid refund ID.'),{status:409});
  return db.transaction(async()=>{
    const refund=await db.prepare('SELECT * FROM public.refunds WHERE id=? FOR UPDATE').get(refundId);
    if(!refund||Number(refund.amount)!==amount)throw Object.assign(new Error('Refund amount does not match the reservation.'),{status:409});
    if(refund.provider_id!=null&&providerId!==null&&Number(refund.provider_id)!==providerId)throw Object.assign(new Error('Refund provider ID does not match.'),{status:409});
    if(finalStatuses.includes(refund.status))return {id:refund.id,status:refund.status,duplicate:true};
    if(refund.status==='processing'&&status==='pending')return {id:refund.id,status:refund.status,duplicate:true};
    const providerRef=String(providerData?.reference||'').trim();
    await db.prepare('UPDATE public.refunds SET status=?,reference=?,provider_id=COALESCE(provider_id,?) WHERE id=?')
      .run(status,providerRef||refund.reference,providerId,refund.id);
    if(['processed','successful'].includes(status)){
      await db.prepare("INSERT INTO public.financial_ledger(id,reference,type,amount,related_id,related_type,description) VALUES (?,?,? ,?,?,?,?) ON CONFLICT(reference) DO NOTHING")
        .run(crypto.randomUUID(),`LED-REF-${refund.id}`,'customer_refund',-amount,refund.id,'refund','Paystack refund processed');
      const payment=await db.prepare('SELECT id,amount FROM public.payments WHERE id=? FOR UPDATE').get(refund.payment_id);
      const refunded=Number((await db.prepare("SELECT COALESCE(SUM(amount),0) total FROM public.refunds WHERE payment_id=? AND status IN ('processed','successful')").get(refund.payment_id)).total);
      if(refunded>=Number(payment.amount))await db.prepare("UPDATE public.payments SET status='refunded',updated_at=now() WHERE id=? AND status='successful'").run(payment.id);
    }
    return {id:refund.id,status,duplicate:false};
  })();
}

export async function applyRefundWebhook(data,eventName){
  const providerId=Number(data?.id);
  const providerRef=String(data?.reference||'').trim();
  const refund=await db.prepare('SELECT id FROM public.refunds WHERE provider_id=? OR reference=? LIMIT 1').get(Number.isSafeInteger(providerId)?providerId:-1,providerRef);
  if(!refund)return false;
  await updateRefundFromProvider(refund.id,{...data,status:eventName.slice('refund.'.length)});
  return true;
}

export async function reconcileRefund(refund,providerId=refund.provider_id){
  if(providerId==null)return {status:'needs_review'};
  const id=Number(providerId);
  if(!Number.isSafeInteger(id)||id<=0)throw Object.assign(new Error('Enter a valid Paystack refund ID.'),{status:400});
  const data=await paystackRequest(`/refund/${id}`);
  const payment=await db.prepare('SELECT reference,provider_ref FROM public.payments WHERE id=?').get(refund.payment_id);
  if(!payment)throw Object.assign(new Error('Refund payment was not found.'),{status:404});
  const transaction=await paystackRequest(`/transaction/verify/${encodeURIComponent(payment.provider_ref||payment.reference)}`);
  const refundTransactionId=Number(typeof data?.transaction==='object'?data.transaction?.id:data?.transaction);
  if(!Number.isSafeInteger(refundTransactionId)||refundTransactionId!==Number(transaction?.id)||transaction?.reference!==(payment.provider_ref||payment.reference))
    throw Object.assign(new Error('Refund belongs to a different transaction.'),{status:409});
  return updateRefundFromProvider(refund.id,data);
}
