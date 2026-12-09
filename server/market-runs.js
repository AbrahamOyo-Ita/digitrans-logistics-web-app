import db from './db.js';
import {audit,notify} from './auth.js';
import {notifyPermissionUsers} from './support-notifications.js';
import {formatKobo} from '../shared/money.js';
import {reconcileMarketRunSpend,MARKET_RUN_OVERAGE_TOLERANCE_PCT} from '../shared/market-run-flow.js';

/** Totals of a Market Run's reviewed expenses, in kobo. */
export async function marketRunExpenseTotals(marketRunId){
  const row=await db.prepare(`SELECT
      COALESCE(SUM(amount) FILTER (WHERE status='approved'),0) approved,
      COUNT(*) FILTER (WHERE status='approved') approved_count,
      COUNT(*) FILTER (WHERE status='pending') pending_count
    FROM public.market_run_expenses WHERE market_run_id=?`).get(marketRunId);
  return {approved:Number(row?.approved||0),approvedCount:Number(row?.approved_count||0),pendingCount:Number(row?.pending_count||0)};
}

/**
 * PRD 6.4 steps 4 and 6. Locks the actual shopping total when it is within 5% of
 * the paid estimate (or the customer already approved the overage); otherwise
 * asks the customer to approve. `from` is the status the caller saw, so the move
 * is atomic. Returns {status, locked, ...}.
 */
export async function reconcileAndLockMarketRun(m,{actor,ip,from=m.status,customerApproved=false}={}){
  const totals=await marketRunExpenseTotals(m.id);
  if(totals.pendingCount)throw Object.assign(new Error('Review every pending expense before locking the actual shopping total.'),{status:409});
  if(!totals.approvedCount)throw Object.assign(new Error('Approve at least one receipt-backed expense before locking the actual shopping total.'),{status:409});
  const spend=reconcileMarketRunSpend(m.estimated_items_cost,totals.approved);
  if(spend.needsApproval&&!customerApproved){
    const moved=await db.prepare(`UPDATE public.market_runs SET status='awaiting_overage_approval',overage_amount=?,overage_status='pending',overage_reason=NULL,updated_at=now()
      WHERE id=? AND status=?`).run(spend.difference,m.id,from);
    if(!moved.changes)throw Object.assign(new Error('This Market Run was just updated. Refresh and try again.'),{status:409});
    await audit(actor,'market_run.overage_approval_requested','market_run',m.id,{status:from},{status:'awaiting_overage_approval',paidItems:spend.paid,actual:spend.actual,overage:spend.difference},null,ip);
    if(m.customer_id)await notify(m.customer_id,'Approve Market Run price change',`Shopping for ${m.reference} came to ${formatKobo(spend.actual)}, ${formatKobo(spend.difference)} above your paid estimate of ${formatKobo(spend.paid)} (more than ${MARKET_RUN_OVERAGE_TOLERANCE_PCT}%). Approve or decline in Market Runs.`,'market_run',m.id);
    return {status:'awaiting_overage_approval',locked:false,...spend};
  }
  const moved=await db.prepare(`UPDATE public.market_runs SET status='expense_approved',actual_shopping_total=?,balance_due=?,actual_locked_at=now(),
      overage_status=CASE WHEN CAST(? AS integer)=1 THEN 'approved' ELSE overage_status END,updated_at=now()
    WHERE id=? AND status=? AND actual_locked_at IS NULL`).run(spend.actual,spend.difference,customerApproved?1:0,m.id,from);
  if(!moved.changes)throw Object.assign(new Error('This Market Run was just updated. Refresh and try again.'),{status:409});
  await audit(actor,'market_run.actual_total_locked','market_run',m.id,{status:from,estimatedItems:spend.paid},{status:'expense_approved',actualShoppingTotal:spend.actual,balanceDue:spend.difference},customerApproved?'Customer approved the overage.':null,ip);
  const balance=spend.difference>0?` ${formatKobo(spend.difference)} is due on delivery.`:spend.difference<0?` ${formatKobo(-spend.difference)} will be refunded to you.`:'';
  if(m.customer_id)await notify(m.customer_id,'Market Run shopping complete',`Final shopping total for ${m.reference}: ${formatKobo(spend.actual)}.${balance}`,'market_run',m.id);
  if(spend.difference!==0)await notifyPermissionUsers('finance.manage','Market Run balance to settle',`${m.reference}: ${spend.difference>0?`collect ${formatKobo(spend.difference)} from`:`refund ${formatKobo(-spend.difference)} to`} the customer.`,'market_run',m.id);
  return {status:'expense_approved',locked:true,...spend};
}
