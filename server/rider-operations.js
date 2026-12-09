import crypto from 'node:crypto';
import db from './db.js';
import {notify} from './auth.js';
import {notifyPermissionUsers} from './support-notifications.js';
import {logger} from './logger.js';

// PRD 9.2: a rider accepts or declines an assignment within 120 seconds; after
// that the job returns to the dispatch queue so it is never stuck with one rider.
export const ASSIGNMENT_RESPONSE_SECONDS=120;
// PRD 9.2 step 5: a 4-digit code the customer shares at handover. Five wrong
// entries lock code entry so it cannot be guessed; photo proof remains available.
export const DELIVERY_CODE_MAX_ATTEMPTS=5;

export function generateDeliveryCode(){return String(crypto.randomInt(0,10000)).padStart(4,'0');}

export function deliveryCodeMatches(expected,given){
  const a=Buffer.from(String(expected||'')),b=Buffer.from(String(given||'').replace(/\s+/g,''));
  return a.length===4&&a.length===b.length&&crypto.timingSafeEqual(a,b);
}

/** Returns timed-out assignments to the queue. Safe to call often; each row moves once. */
export async function expireStaleAssignments(){
  const stale=await db.prepare(`SELECT da.id,da.delivery_id,da.rider_id,d.reference,d.status FROM public.delivery_assignments da JOIN public.deliveries d ON d.id=da.delivery_id
    WHERE da.status='assigned' AND d.status='assigned' AND da.created_at < now() - make_interval(secs => ?) LIMIT 50`).all(ASSIGNMENT_RESPONSE_SECONDS);
  let expired=0;
  for(const row of stale){
    try{
      const moved=await db.transaction(async()=>{
        const a=await db.prepare("UPDATE public.delivery_assignments SET status='rejected',reason=? WHERE id=? AND status='assigned'").run(`No response within ${ASSIGNMENT_RESPONSE_SECONDS} seconds`,row.id);
        if(!a.changes)return false;
        const d=await db.prepare("UPDATE public.deliveries SET status='awaiting_assignment',updated_at=now() WHERE id=? AND status='assigned'").run(row.delivery_id);
        if(!d.changes)throw Object.assign(new Error('Delivery moved on'),{status:409});
        await db.prepare('INSERT INTO public.delivery_status_history (id,delivery_id,prev_status,new_status,actor_role,notes) VALUES (?,?,?,?,?,?)').run(crypto.randomUUID(),row.delivery_id,'assigned','awaiting_assignment','system',`Rider did not respond within ${ASSIGNMENT_RESPONSE_SECONDS} seconds`);
        return true;
      })();
      if(!moved)continue;
      expired++;
      await notify(row.rider_id,'Assignment expired',`Delivery ${row.reference} was returned to dispatch because it was not accepted within ${ASSIGNMENT_RESPONSE_SECONDS/60} minutes.`,'delivery',row.delivery_id);
      await notifyPermissionUsers('deliveries.assign','Assignment timed out',`Delivery ${row.reference} was not accepted in time and is back in the dispatch queue.`,'delivery',row.delivery_id);
    }catch(error){if(error?.status!==409)logger.warn('dispatch.assignment_expiry_failed',{deliveryId:row.delivery_id,error});}
  }
  return expired;
}

/** SQL for the part of one rider_earnings row (alias e) still owed to the rider. */
export const EARNING_CONSUMED_SQL=`
    COALESCE((SELECT SUM(si.amount) FROM rider_settlement_items si JOIN rider_settlements s ON s.id=si.settlement_id WHERE si.earnings_id=e.id AND s.status IN ('pending','approved','paid')),0) settled,
    COALESCE((SELECT SUM(wi.amount) FROM rider_withdrawal_items wi JOIN withdrawal_requests w ON w.id=wi.withdrawal_id WHERE wi.earnings_id=e.id AND w.status IN ('requested','under_review','approved','processing','paid')),0) withdrawn,
    COALESCE((SELECT SUM(co.amount) FROM rider_cash_offsets co WHERE co.earnings_id=e.id),0) cash_offset`;
export const earningAvailable=e=>Math.max(0,Number(e.rider_earnings)-Number(e.settled)-Number(e.withdrawn)-Number(e.cash_offset||0));

/** Cash a rider still holds for DigiTrans, in kobo. */
export async function riderCashOutstanding(riderId){
  const row=await db.prepare(`SELECT COALESCE(SUM(c.amount-c.remitted_amount-COALESCE((SELECT SUM(o.amount) FROM rider_cash_offsets o WHERE o.cash_collection_id=c.id),0)),0) owed
    FROM rider_cash_collections c WHERE c.rider_id=?`).get(riderId);
  return Math.max(0,Number(row?.owed||0));
}

/**
 * PRD 15.2: debits collected cash against the rider's unpaid earnings, oldest first.
 * Call inside a transaction after earnings or cash records change.
 */
export async function allocateCashOffsets(riderId){
  const collections=await db.prepare(`SELECT c.id,c.amount-c.remitted_amount-COALESCE((SELECT SUM(o.amount) FROM rider_cash_offsets o WHERE o.cash_collection_id=c.id),0) owed
    FROM rider_cash_collections c WHERE c.rider_id=? ORDER BY c.created_at,c.id FOR UPDATE`).all(riderId);
  const owing=collections.map(c=>({...c,owed:Number(c.owed)})).filter(c=>c.owed>0);
  if(!owing.length)return 0;
  const earnings=(await db.prepare(`SELECT e.id,e.rider_earnings,${EARNING_CONSUMED_SQL} FROM rider_earnings e WHERE e.rider_id=? ORDER BY e.created_at,e.id`).all(riderId))
    .map(e=>({id:e.id,available:earningAvailable(e)})).filter(e=>e.available>0);
  let applied=0;
  for(const c of owing){
    for(const e of earnings){
      if(c.owed<=0)break;
      if(e.available<=0)continue;
      const amount=Math.min(c.owed,e.available);
      await db.prepare(`INSERT INTO rider_cash_offsets (cash_collection_id,earnings_id,amount) VALUES (?,?,?)
        ON CONFLICT (cash_collection_id,earnings_id) DO UPDATE SET amount=rider_cash_offsets.amount+excluded.amount`).run(c.id,e.id,amount);
      await db.prepare('INSERT INTO financial_ledger (id,reference,type,amount,related_id,related_type,description) VALUES (?,?,?,?,?,?,?)').run(crypto.randomUUID(),`LED-OFF-${crypto.randomBytes(8).toString('hex').toUpperCase()}`,'rider_cash_offset',amount,c.id,'rider_cash_collection','Cash fare debited against rider earnings');
      c.owed-=amount;e.available-=amount;applied+=amount;
    }
  }
  return applied;
}
