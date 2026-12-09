import crypto from 'node:crypto';
import db from './db.js';
import {notify,audit} from './auth.js';
import {notifyPermissionUsers} from './support-notifications.js';
import {paymentsAvailable,paystackRequest} from './payments.js';
import {formatKobo} from '../shared/money.js';
import {logger} from './logger.js';

// PRD 10.4 step 4: after Finance approves a rider withdrawal, Paystack Transfers
// sends the money to the rider's verified bank account. Finance still presses the
// button; nothing pays out without a human approval. The webhook confirms the result.

export function transfersEnabled(env=process.env){
  return paymentsAvailable(env)&&String(env.PAYSTACK_TRANSFERS_ENABLED||'').trim().toLowerCase()==='true';
}

/** Paystack transfer references: 16–50 chars of lowercase letters, digits, '-' and '_'. */
export function transferReferenceFor(withdrawal){
  const base=`dt-wd-${String(withdrawal.reference||withdrawal.id).toLowerCase().replace(/[^a-z0-9_-]/g,'')}`;
  return base.length>=16?base.slice(0,50):`${base}-${String(withdrawal.id).replace(/[^a-z0-9]/gi,'').toLowerCase()}`.slice(0,50);
}

const SETTLEMENT_STATUS_SQL=`UPDATE rider_earnings SET settlement_status=CASE WHEN rider_earnings<=
  COALESCE((SELECT SUM(si.amount) FROM rider_settlement_items si JOIN rider_settlements st ON st.id=si.settlement_id WHERE si.earnings_id=rider_earnings.id AND st.status='paid'),0)+
  COALESCE((SELECT SUM(wi.amount) FROM rider_withdrawal_items wi JOIN withdrawal_requests wr ON wr.id=wi.withdrawal_id WHERE wi.earnings_id=rider_earnings.id AND wr.status='paid'),0)+
  COALESCE((SELECT SUM(co.amount) FROM rider_cash_offsets co WHERE co.earnings_id=rider_earnings.id),0)
  THEN 'paid' ELSE 'pending' END WHERE id=?`;

async function recipientFor(rider){
  if(rider.paystack_recipient_code&&rider.paystack_recipient_account===`${rider.bank_code}:${rider.bank_account_number}`)return rider.paystack_recipient_code;
  const data=await paystackRequest('/transferrecipient',{method:'POST',body:{type:'nuban',name:rider.bank_account_name,account_number:rider.bank_account_number,bank_code:rider.bank_code,currency:'NGN'}});
  if(!data?.recipient_code)throw Object.assign(new Error('Paystack did not return a transfer recipient.'),{status:502});
  await db.prepare('UPDATE riders SET paystack_recipient_code=?,paystack_recipient_account=? WHERE user_id=?').run(data.recipient_code,`${rider.bank_code}:${rider.bank_account_number}`,rider.user_id);
  return data.recipient_code;
}

/** Starts the Paystack transfer for an approved withdrawal. */
export async function startWithdrawalTransfer(withdrawalId,{actor,ip}={}){
  if(!transfersEnabled())throw Object.assign(new Error('Paystack payouts are not switched on. Pay manually and record the reference.'),{status:503});
  const w=await db.prepare('SELECT * FROM withdrawal_requests WHERE id=?').get(withdrawalId);
  if(!w)throw Object.assign(new Error('Withdrawal request not found.'),{status:404});
  if(w.status!=='approved')throw Object.assign(new Error('Approve the withdrawal before paying it out.'),{status:409});
  const rider=await db.prepare('SELECT * FROM riders WHERE user_id=?').get(w.rider_id);
  if(!rider?.bank_code||!rider.bank_verified_at||!rider.bank_account_number)throw Object.assign(new Error('The rider must verify their bank account in their profile before a Paystack payout.'),{status:409});
  const reference=w.transfer_reference||transferReferenceFor(w);
  const claimed=await db.prepare("UPDATE withdrawal_requests SET status='processing',transfer_reference=?,transfer_status='initiating',failure_reason=NULL WHERE id=? AND status='approved'").run(reference,w.id);
  if(!claimed.changes)throw Object.assign(new Error('This withdrawal was just updated. Refresh and try again.'),{status:409});
  let data;
  try{
    const recipient=await recipientFor(rider);
    // The reference is fixed per withdrawal, so Paystack rejects any accidental duplicate.
    data=await paystackRequest('/transfer',{method:'POST',body:{source:'balance',amount:Number(w.amount),recipient,reference,reason:`DigiTrans rider withdrawal ${w.reference}`,currency:'NGN'}});
  }catch(error){
    await db.prepare("UPDATE withdrawal_requests SET status='approved',transfer_status='not_started',failure_reason=? WHERE id=? AND status='processing'").run(String(error.message||'Transfer failed').slice(0,300),w.id);
    logger.warn('payouts.transfer_start_failed',{withdrawalId:w.id,providerStatus:error?.providerStatus||null});
    throw Object.assign(new Error('Paystack could not start this transfer. Check your Paystack balance and that transfers are enabled, then try again.'),{status:502});
  }
  const status=String(data?.status||'pending').toLowerCase();
  await db.prepare('UPDATE withdrawal_requests SET transfer_code=?,transfer_status=?,payout_reference=? WHERE id=?').run(data?.transfer_code||null,status,data?.transfer_code||reference,w.id);
  await audit(actor,'withdrawal.transfer_started','withdrawal',w.id,{status:'approved'},{status:'processing',transferReference:reference,providerStatus:status},null,ip);
  if(status==='success')await completeWithdrawalTransfer({reference,providerStatus:'success'});
  return {status:status==='success'?'paid':'processing',providerStatus:status,reference,
    message:status==='otp'?'Paystack is asking for an OTP. Finalise the transfer in your Paystack dashboard, or turn off transfer OTP for API payouts.':'Transfer sent to Paystack. It is confirmed automatically when the bank credits the rider.'};
}

/** Applies a transfer outcome from the webhook or a status check. Idempotent. */
export async function completeWithdrawalTransfer({reference,providerStatus,reason}){
  const w=await db.prepare('SELECT * FROM withdrawal_requests WHERE transfer_reference=?').get(reference);
  if(!w)return {matched:false};
  const status=String(providerStatus||'').toLowerCase();
  if(status==='success'){
    const done=await db.transaction(async()=>{
      const moved=await db.prepare("UPDATE withdrawal_requests SET status='paid',transfer_status='success' WHERE id=? AND status='processing'").run(w.id);
      if(!moved.changes)return false;
      await db.prepare('INSERT INTO financial_ledger (id,reference,type,amount,related_id,related_type,description) VALUES (?,?,?,?,?,?,?) ON CONFLICT (reference) DO NOTHING').run(crypto.randomUUID(),`WD-${w.reference}`,'rider_withdrawal_transfer',-Number(w.amount),w.id,'withdrawal',`Paystack transfer ${w.transfer_code||reference}`);
      for(const item of await db.prepare('SELECT earnings_id FROM rider_withdrawal_items WHERE withdrawal_id=?').all(w.id))await db.prepare(SETTLEMENT_STATUS_SQL).run(item.earnings_id);
      return true;
    })();
    if(done){
      await audit(null,'withdrawal.transfer_succeeded','withdrawal',w.id,{status:'processing'},{status:'paid',reference},null,null);
      await notify(w.rider_id,'Withdrawal paid',`${formatKobo(w.amount)} has been sent to your bank account (${w.reference}).`,'finance',w.id);
    }
    return {matched:true,status:'paid',changed:done};
  }
  if(['failed','reversed'].includes(status)){
    const done=await db.transaction(async()=>{
      const was=await db.prepare('SELECT status FROM withdrawal_requests WHERE id=? FOR UPDATE').get(w.id);
      if(!['processing','paid'].includes(was?.status))return false;
      await db.prepare("UPDATE withdrawal_requests SET status='failed',transfer_status=?,failure_reason=? WHERE id=?").run(status,String(reason||`Transfer ${status}`).slice(0,300),w.id);
      if(was.status==='paid'){
        await db.prepare('INSERT INTO financial_ledger (id,reference,type,amount,related_id,related_type,description) VALUES (?,?,?,?,?,?,?) ON CONFLICT (reference) DO NOTHING').run(crypto.randomUUID(),`WD-REV-${w.reference}`,'rider_withdrawal_reversed',Number(w.amount),w.id,'withdrawal',`Paystack transfer ${status}`);
        for(const item of await db.prepare('SELECT earnings_id FROM rider_withdrawal_items WHERE withdrawal_id=?').all(w.id))await db.prepare(SETTLEMENT_STATUS_SQL).run(item.earnings_id);
      }
      return true;
    })();
    if(done){
      await audit(null,`withdrawal.transfer_${status}`,'withdrawal',w.id,null,{status:'failed',reference},reason||null,null);
      await notify(w.rider_id,'Withdrawal not completed',`The bank transfer for ${w.reference} ${status==='reversed'?'was reversed':'failed'}. The amount is back in your available balance.`,'finance',w.id);
      await notifyPermissionUsers('finance.manage','Rider payout failed',`Paystack transfer for ${w.reference} ${status}. The rider's balance was restored.`,'withdrawal',w.id);
    }
    return {matched:true,status:'failed',changed:done};
  }
  return {matched:true,status:'processing',changed:false};
}

/** Asks Paystack for the current state of a processing transfer. */
export async function verifyWithdrawalTransfer(withdrawalId){
  const w=await db.prepare('SELECT * FROM withdrawal_requests WHERE id=?').get(withdrawalId);
  if(!w?.transfer_reference)throw Object.assign(new Error('This withdrawal has no Paystack transfer.'),{status:404});
  const data=await paystackRequest(`/transfer/verify/${encodeURIComponent(w.transfer_reference)}`);
  return completeWithdrawalTransfer({reference:w.transfer_reference,providerStatus:data?.status,reason:data?.reason});
}
