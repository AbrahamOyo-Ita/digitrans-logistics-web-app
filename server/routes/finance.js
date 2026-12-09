import {asyncRouter} from '../async-router.js';
import crypto from 'crypto';
import db from '../db.js';
import { requireAuth, requirePermission, notify, audit } from '../auth.js';
import { parseDateRange, parsePagination, parseSearchQuery } from '../query-filters.js';
import {formatKobo,nairaToKobo} from '../../shared/money.js';
import {EARNING_CONSUMED_SQL,earningAvailable,allocateCashOffsets} from '../rider-operations.js';
import {transfersEnabled,startWithdrawalTransfer,verifyWithdrawalTransfer} from '../payouts.js';

const router=asyncRouter();
const id=()=>crypto.randomUUID();
const ref=p=>`${p}-${new Date().toISOString().slice(0,10).replaceAll('-','')}-${crypto.randomBytes(8).toString('hex').toUpperCase()}`;

router.get('/finance/summary',requireAuth,requirePermission('finance.read'),async (_req, res) => {
  const earnings=await db.prepare("SELECT COUNT(*) deliveries,COALESCE(SUM(rider_earnings),0) rider_payable,COALESCE(SUM(digitrans_share),0) platform_share,COALESCE(SUM(eligible_fee),0) fees FROM rider_earnings").get();
  const pending=await db.prepare("SELECT COUNT(*) records,COALESCE(SUM(rider_earnings),0) total FROM rider_earnings WHERE settlement_status='pending'").get();
  const outstanding=await db.prepare("SELECT COUNT(*) records,COALESCE(SUM(amount),0) total FROM withdrawal_requests WHERE status IN ('requested','under_review','approved','processing')").get();
  const payments=await db.prepare("SELECT status,COUNT(*) count,COALESCE(SUM(amount),0) total FROM payments GROUP BY status").all();
  const marketExpenses=await db.prepare("SELECT COUNT(*) count,COALESCE(SUM(amount),0) total FROM market_run_expenses WHERE status='pending'").get();
  res.json({earnings,pending,outstanding,payments,marketExpenses});
});

router.get('/finance/earnings',requireAuth,requirePermission('finance.read'),async (req, res) => {
  const settlementStatus=String(req.query.settlementStatus||req.query.status||'').trim()||null;
  if(settlementStatus&&!['pending','settled','paid'].includes(settlementStatus))return res.status(400).json({error:'Choose a valid settlement status.'});
  const search=parseSearchQuery(req.query.search);
  let from=null,to=null;
  try{({from,to}=parseDateRange(req.query));}catch(error){return res.status(error.status||400).json({error:error.message});}
  const {page,limit,offset}=parsePagination(req.query,{defaultLimit:100,maxLimit:100});
  const total=Number((await db.prepare(`SELECT COUNT(*) total FROM rider_earnings e JOIN profiles p ON p.user_id=e.rider_id JOIN deliveries d ON d.id=e.delivery_id
    WHERE (CAST(? AS text) IS NULL OR e.settlement_status=?)
      AND (CAST(? AS text) IS NULL OR p.full_name ILIKE ? OR d.reference ILIKE ? OR e.reference ILIKE ?)
      AND (CAST(? AS date) IS NULL OR e.created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR e.created_at < (CAST(? AS date) + INTERVAL '1 day'))`).get(settlementStatus,settlementStatus,search,search,search,search,from,from,to,to))?.total||0);
  const rows=await db.prepare(`SELECT e.*,p.full_name rider_name,d.reference delivery_reference,d.created_at delivered_at FROM rider_earnings e JOIN profiles p ON p.user_id=e.rider_id JOIN deliveries d ON d.id=e.delivery_id
    WHERE (CAST(? AS text) IS NULL OR e.settlement_status=?)
      AND (CAST(? AS text) IS NULL OR p.full_name ILIKE ? OR d.reference ILIKE ? OR e.reference ILIKE ?)
      AND (CAST(? AS date) IS NULL OR e.created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR e.created_at < (CAST(? AS date) + INTERVAL '1 day'))
    ORDER BY e.created_at DESC LIMIT ? OFFSET ?`).all(settlementStatus,settlementStatus,search,search,search,search,from,from,to,to,limit,offset);
  res.json({earnings:rows,page,pages:Math.ceil(total/limit),total,countOnPage:rows.length});
});
router.get('/finance/ledger',requireAuth,requirePermission('finance.read'),async (req, res) => {
  const type=String(req.query.type||'').trim()||null,search=parseSearchQuery(req.query.search);
  let from=null,to=null;
  try{({from,to}=parseDateRange(req.query));}catch(error){return res.status(error.status||400).json({error:error.message});}
  const {page,limit,offset}=parsePagination(req.query,{defaultLimit:100,maxLimit:100});
  const total=Number((await db.prepare(`SELECT COUNT(*) total FROM financial_ledger
    WHERE (CAST(? AS text) IS NULL OR type=?)
      AND (CAST(? AS text) IS NULL OR reference ILIKE ? OR COALESCE(description,'') ILIKE ? OR COALESCE(related_id,'') ILIKE ?)
      AND (CAST(? AS date) IS NULL OR created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR created_at < (CAST(? AS date) + INTERVAL '1 day'))`).get(type,type,search,search,search,search,from,from,to,to))?.total||0);
  const rows=await db.prepare(`SELECT * FROM financial_ledger
    WHERE (CAST(? AS text) IS NULL OR type=?)
      AND (CAST(? AS text) IS NULL OR reference ILIKE ? OR COALESCE(description,'') ILIKE ? OR COALESCE(related_id,'') ILIKE ?)
      AND (CAST(? AS date) IS NULL OR created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR created_at < (CAST(? AS date) + INTERVAL '1 day'))
    ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(type,type,search,search,search,search,from,from,to,to,limit,offset);
  res.json({ledger:rows,page,pages:Math.ceil(total/limit),total,countOnPage:rows.length});
});

router.post('/finance/settlements',requireAuth,requirePermission('finance.manage'),async (req, res) => {
  const cutoff=req.body?.throughDate ? String(req.body.throughDate) : new Date().toISOString().slice(0,10);
  if(!/^\d{4}-\d{2}-\d{2}$/.test(cutoff)||Number.isNaN(Date.parse(cutoff)))return res.status(400).json({error:'Choose a valid settlement cutoff date.'});
  // Cash a rider collected is debited first, so settlements only pay what is truly owed.
  for(const r of await db.prepare('SELECT DISTINCT rider_id FROM rider_cash_collections').all())await db.transaction(async()=>allocateCashOffsets(r.rider_id))();
  const eligible=(await db.prepare(`SELECT e.id,e.rider_id,e.rider_earnings,${EARNING_CONSUMED_SQL}
    FROM rider_earnings e WHERE e.created_at::date<=?::date ORDER BY e.created_at,e.id`).all(cutoff)).map(e=>({...e,available:earningAvailable(e)})).filter(e=>e.available>0);
  if(!eligible.length)return res.status(409).json({error:'There are no unreconciled earnings for that date.'});
  const grouped=new Map();for(const e of eligible){const list=grouped.get(e.rider_id)||[];list.push(e);grouped.set(e.rider_id,list);}
  const settlementIds=[];
  const create=db.transaction(async () => {
    for(const [riderId,rows] of grouped){
      const settlementId=id();settlementIds.push(settlementId);
      const total=rows.reduce((sum,e)=>sum+e.available,0);
      await db.prepare('INSERT INTO rider_settlements (id,settlement_date,total_payable) VALUES (?,?,?)').run(settlementId,cutoff,total);
      for(const e of rows)await db.prepare('INSERT INTO rider_settlement_items (settlement_id,rider_id,earnings_id,amount) VALUES (?,?,?,?)').run(settlementId,riderId,e.id,e.available);
    }
  });
  await create();
  await audit(req.user,'rider.settlements_created','settlement',settlementIds.join(','),null,{count:settlementIds.length,cutoff},null,req.ip);
  res.status(201).json({settlements:await db.prepare(`SELECT s.*,p.full_name rider_name,COUNT(si.earnings_id) delivery_count FROM rider_settlements s JOIN rider_settlement_items si ON si.settlement_id=s.id JOIN profiles p ON p.user_id=si.rider_id WHERE s.id IN (${settlementIds.map(()=>'?').join(',')}) GROUP BY s.id,p.full_name`).all(...settlementIds)});
});
router.get('/finance/settlements',requireAuth,requirePermission('finance.read'),async (req, res) => {
  const status=String(req.query.status||'').trim()||null,search=parseSearchQuery(req.query.search);
  if(status&&!['pending','approved','paid'].includes(status))return res.status(400).json({error:'Choose a valid settlement status.'});
  let from=null,to=null;
  try{({from,to}=parseDateRange(req.query));}catch(error){return res.status(error.status||400).json({error:error.message});}
  const {page,limit,offset}=parsePagination(req.query,{defaultLimit:100,maxLimit:100});
  const total=Number((await db.prepare(`SELECT COUNT(*) total FROM (
    SELECT s.id FROM rider_settlements s JOIN rider_settlement_items si ON si.settlement_id=s.id JOIN profiles p ON p.user_id=si.rider_id
    WHERE (CAST(? AS text) IS NULL OR s.status=?)
      AND (CAST(? AS text) IS NULL OR p.full_name ILIKE ? OR COALESCE(s.payout_reference,'') ILIKE ? OR s.id ILIKE ?)
      AND (CAST(? AS date) IS NULL OR s.created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR s.created_at < (CAST(? AS date) + INTERVAL '1 day'))
    GROUP BY s.id,si.rider_id,p.full_name
  ) sub`).get(status,status,search,search,search,search,from,from,to,to))?.total||0);
  const rows=await db.prepare(`SELECT s.*,p.full_name rider_name,si.rider_id,COUNT(si.earnings_id) delivery_count FROM rider_settlements s JOIN rider_settlement_items si ON si.settlement_id=s.id JOIN profiles p ON p.user_id=si.rider_id
    WHERE (CAST(? AS text) IS NULL OR s.status=?)
      AND (CAST(? AS text) IS NULL OR p.full_name ILIKE ? OR COALESCE(s.payout_reference,'') ILIKE ? OR s.id ILIKE ?)
      AND (CAST(? AS date) IS NULL OR s.created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR s.created_at < (CAST(? AS date) + INTERVAL '1 day'))
    GROUP BY s.id,si.rider_id,p.full_name ORDER BY s.created_at DESC LIMIT ? OFFSET ?`).all(status,status,search,search,search,search,from,from,to,to,limit,offset);
  res.json({settlements:rows,page,pages:Math.ceil(total/limit),total,countOnPage:rows.length});
});
router.post('/finance/settlements/:id/approve',requireAuth,requirePermission('finance.manage'),async (req, res) => {
  const s=await db.prepare('SELECT * FROM rider_settlements WHERE id=?').get(req.params.id);
  if(!s)return res.status(404).json({error:'Settlement not found.'});
  if(s.status!=='pending')return res.status(409).json({error:'Only pending settlements can be approved.'});
  await db.prepare("UPDATE rider_settlements SET status='approved' WHERE id=?").run(s.id);
  await audit(req.user,'settlement.approved','settlement',s.id,{status:s.status},{status:'approved'},String(req.body?.reason||'Finance review'),req.ip);
  res.json({status:'approved'});
});
router.post('/finance/settlements/:id/payout',requireAuth,requirePermission('finance.manage'),async (req, res) => {
  const s=await db.prepare('SELECT * FROM rider_settlements WHERE id=?').get(req.params.id);
  if(!s)return res.status(404).json({error:'Settlement not found.'});
  if(s.status!=='approved')return res.status(409).json({error:'Settlement must be approved before payout.'});
  const payoutRef=String(req.body?.payoutReference||'').trim();
  if(payoutRef.length<4||req.body?.verified!==true)return res.status(400).json({error:'Enter the payout provider reference and confirm that the payout has been independently verified.'});
  const items=await db.prepare('SELECT * FROM rider_settlement_items WHERE settlement_id=?').all(s.id);
  const paid=db.transaction(async () => {
    await db.prepare("UPDATE rider_settlements SET status='paid',payout_reference=? WHERE id=?").run(payoutRef,s.id);
    for(const item of items){
      await db.prepare(`UPDATE rider_earnings SET settlement_status=CASE WHEN rider_earnings<=
        COALESCE((SELECT SUM(si.amount) FROM rider_settlement_items si JOIN rider_settlements st ON st.id=si.settlement_id WHERE si.earnings_id=rider_earnings.id AND st.status='paid'),0)+
        COALESCE((SELECT SUM(wi.amount) FROM rider_withdrawal_items wi JOIN withdrawal_requests wr ON wr.id=wi.withdrawal_id WHERE wi.earnings_id=rider_earnings.id AND wr.status='paid'),0)+
        COALESCE((SELECT SUM(co.amount) FROM rider_cash_offsets co WHERE co.earnings_id=rider_earnings.id),0)
        THEN 'paid' ELSE 'pending' END WHERE id=?`).run(item.earnings_id);
      await db.prepare('INSERT INTO financial_ledger (id,reference,type,amount,related_id,related_type,description) VALUES (?,?,?,?,?,?,?)').run(id(),`SET-${s.id}-${item.earnings_id}`,'rider_payout',-item.amount,item.earnings_id,'rider_earning',`Verified payout ${payoutRef}`);
      await notify(item.rider_id,'Rider settlement paid',`Your settlement of ${formatKobo(item.amount)} has been recorded.`,'finance',s.id);
    }
  });
  await paid();await audit(req.user,'settlement.paid','settlement',s.id,{status:s.status},{status:'paid',payoutReference:payoutRef},'Provider payout verified',req.ip);
  res.json({status:'paid',payoutReference:payoutRef});
});

router.get('/finance/withdrawals',requireAuth,requirePermission('finance.read'),async (req, res) => {
  const status=String(req.query.status||'').trim()||null,search=parseSearchQuery(req.query.search);
  if(status&&!['requested','under_review','approved','processing','paid','rejected','failed'].includes(status))return res.status(400).json({error:'Choose a valid withdrawal status.'});
  let from=null,to=null;
  try{({from,to}=parseDateRange(req.query));}catch(error){return res.status(error.status||400).json({error:error.message});}
  const {page,limit,offset}=parsePagination(req.query,{defaultLimit:100,maxLimit:100});
  const total=Number((await db.prepare(`SELECT COUNT(*) total FROM withdrawal_requests w JOIN profiles p ON p.user_id=w.rider_id JOIN users u ON u.id=w.rider_id
    WHERE (CAST(? AS text) IS NULL OR w.status=?)
      AND (CAST(? AS text) IS NULL OR p.full_name ILIKE ? OR w.reference ILIKE ? OR COALESCE(w.payout_reference,'') ILIKE ?)
      AND (CAST(? AS date) IS NULL OR w.created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR w.created_at < (CAST(? AS date) + INTERVAL '1 day'))`).get(status,status,search,search,search,search,from,from,to,to))?.total||0);
  const rows=await db.prepare(`SELECT w.*,p.full_name rider_name,u.phone FROM withdrawal_requests w JOIN profiles p ON p.user_id=w.rider_id JOIN users u ON u.id=w.rider_id
    WHERE (CAST(? AS text) IS NULL OR w.status=?)
      AND (CAST(? AS text) IS NULL OR p.full_name ILIKE ? OR w.reference ILIKE ? OR COALESCE(w.payout_reference,'') ILIKE ?)
      AND (CAST(? AS date) IS NULL OR w.created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR w.created_at < (CAST(? AS date) + INTERVAL '1 day'))
    ORDER BY w.created_at DESC LIMIT ? OFFSET ?`).all(status,status,search,search,search,search,from,from,to,to,limit,offset);
  res.json({withdrawals:rows,page,pages:Math.ceil(total/limit),total,countOnPage:rows.length});
});
router.post('/finance/withdrawals/:id/status',requireAuth,requirePermission('finance.manage'),async (req, res) => {
  const w=await db.prepare('SELECT * FROM withdrawal_requests WHERE id=?').get(req.params.id);
  if(!w)return res.status(404).json({error:'Withdrawal request not found.'});
  const next=String(req.body?.status||''),reason=String(req.body?.reason||'').trim();
  const allowed={requested:['under_review','rejected'],under_review:['approved','rejected'],approved:['processing','rejected'],processing:['paid','failed']};
  if(!(allowed[w.status]||[]).includes(next))return res.status(409).json({error:`Cannot move a withdrawal from ${w.status} to ${next}.`});
  if(w.status==='processing'&&w.transfer_reference)return res.status(409).json({error:'This withdrawal is being paid through Paystack. Use “Check transfer” to update it.'});
  const payoutReference=String(req.body?.payoutReference||'').trim();
  if(next==='paid'&&(!payoutReference||req.body?.verified!==true))return res.status(400).json({error:'A provider payout reference and independent verification are required.'});
  const update=db.transaction(async () => {
    await db.prepare('UPDATE withdrawal_requests SET status=?,payout_reference=COALESCE(?,payout_reference) WHERE id=?').run(next,next==='paid'?payoutReference:null,w.id);
    if(next==='paid'){
      await db.prepare('INSERT INTO financial_ledger (id,reference,type,amount,related_id,related_type,description) VALUES (?,?,?,?,?,?,?)').run(id(),`WD-${w.reference}`,'rider_withdrawal',-w.amount,w.id,'withdrawal',`Verified payout ${payoutReference}`);
      const items=await db.prepare('SELECT earnings_id FROM rider_withdrawal_items WHERE withdrawal_id=?').all(w.id);
      for(const item of items)await db.prepare(`UPDATE rider_earnings SET settlement_status=CASE WHEN rider_earnings<=
        COALESCE((SELECT SUM(si.amount) FROM rider_settlement_items si JOIN rider_settlements st ON st.id=si.settlement_id WHERE si.earnings_id=rider_earnings.id AND st.status='paid'),0)+
        COALESCE((SELECT SUM(wi.amount) FROM rider_withdrawal_items wi JOIN withdrawal_requests wr ON wr.id=wi.withdrawal_id WHERE wi.earnings_id=rider_earnings.id AND wr.status='paid'),0)+
        COALESCE((SELECT SUM(co.amount) FROM rider_cash_offsets co WHERE co.earnings_id=rider_earnings.id),0)
        THEN 'paid' ELSE 'pending' END WHERE id=?`).run(item.earnings_id);
    }
  });
  await update();await notify(w.rider_id,'Withdrawal '+next,reason||`Your withdrawal request is ${next}.`,'finance',w.id);
  await audit(req.user,'withdrawal.status_changed','withdrawal',w.id,{status:w.status},{status:next,payoutReference:next==='paid'?payoutReference:null},reason,req.ip);
  res.json({status:next});
});

router.get('/finance/payouts/config',requireAuth,requirePermission('finance.read'),async(_req,res)=>res.json({paystackTransfers:transfersEnabled()}));
router.post('/finance/withdrawals/:id/transfer',requireAuth,requirePermission('finance.manage'),async(req,res)=>{
  try{res.json(await startWithdrawalTransfer(req.params.id,{actor:req.user,ip:req.ip}));}
  catch(error){res.status(error.status||502).json({error:error.status?error.message:'The payout could not be started.'});}
});
router.post('/finance/withdrawals/:id/transfer/verify',requireAuth,requirePermission('finance.manage'),async(req,res)=>{
  try{res.json(await verifyWithdrawalTransfer(req.params.id));}
  catch(error){res.status(error.status&&error.status<500?error.status:502).json({error:error.status&&error.status<500?error.message:'Paystack could not confirm this transfer yet.'});}
});
router.get('/finance/trial-balance',requireAuth,requirePermission('finance.read'),async(_req,res)=>{
  const accounts=(await db.prepare('SELECT account,COALESCE(SUM(debit),0) debit,COALESCE(SUM(credit),0) credit FROM financial_journal GROUP BY account ORDER BY account').all())
    .map(a=>({account:a.account,debit:Number(a.debit),credit:Number(a.credit),balance:Number(a.debit)-Number(a.credit)}));
  const totals=accounts.reduce((t,a)=>({debit:t.debit+a.debit,credit:t.credit+a.credit}),{debit:0,credit:0});
  const unbalanced=await db.prepare('SELECT ledger_id,SUM(debit) debit,SUM(credit) credit FROM financial_journal GROUP BY ledger_id HAVING SUM(debit)<>SUM(credit) LIMIT 50').all();
  const unposted=await db.prepare('SELECT COUNT(*) count FROM financial_ledger l WHERE amount<>0 AND NOT EXISTS (SELECT 1 FROM financial_journal j WHERE j.ledger_id=l.id)').get();
  res.json({accounts,totals,balanced:totals.debit===totals.credit&&!unbalanced.length,unbalancedEntries:unbalanced,unpostedEntries:Number(unposted.count)});
});

router.get('/finance/market-expenses',requireAuth,requirePermission('finance.read'),async (req, res) => {
  const rows=await db.prepare(`SELECT e.*,m.reference market_reference,m.customer_id,m.status market_status FROM market_run_expenses e JOIN market_runs m ON m.id=e.market_run_id ORDER BY e.created_at DESC LIMIT 200`).all();
  res.json({expenses:rows});
});
router.post('/finance/market-expenses/:id/decision',requireAuth,requirePermission('finance.manage'),async (req, res) => {
  const expense=await db.prepare('SELECT * FROM market_run_expenses WHERE id=?').get(req.params.id);
  if(!expense)return res.status(404).json({error:'Expense not found.'});
  const status=String(req.body?.status||''),reason=String(req.body?.reason||'').trim();
  if(!['approved','rejected'].includes(status)||expense.status!=='pending')return res.status(409).json({error:'This expense cannot be reviewed.'});
  if(status==='rejected'&&reason.length<3)return res.status(400).json({error:'Add a reason for rejecting this expense.'});
  if(status==='approved'&&!expense.receipt_path)return res.status(409).json({error:'Upload the receipt photo before approving this expense.'});
  // The paid estimate (estimated_items_cost) is never rewritten: the actual total is
  // reconciled against it and locked when operations moves the run to expense approved.
  const reviewed=await db.prepare("UPDATE market_run_expenses SET status=? WHERE id=? AND status='pending'").run(status,expense.id);
  if(!reviewed.changes)return res.status(409).json({error:'This expense was just reviewed. Refresh and try again.'});
  const total=Number((await db.prepare("SELECT COALESCE(SUM(amount),0) total FROM market_run_expenses WHERE market_run_id=? AND status='approved'").get(expense.market_run_id)).total);
  await audit(req.user,`market_expense.${status}`,'market_run_expense',expense.id,{status:expense.status},{status,amount:expense.amount},reason,req.ip);
  res.json({status,approvedExpenses:total});
});

// PRD 15.2: cash fares riders hold, what was offset against earnings, and remittances.
router.get('/finance/cash-collections',requireAuth,requirePermission('finance.read'),async (_req, res) => {
  const rows=await db.prepare(`SELECT c.id,c.reference,c.rider_id,c.amount,c.remitted_amount,c.remittance_reference,c.remitted_at,c.created_at,d.reference delivery_reference,p.full_name rider_name,
      COALESCE((SELECT SUM(o.amount) FROM rider_cash_offsets o WHERE o.cash_collection_id=c.id),0) offset_amount
    FROM rider_cash_collections c JOIN deliveries d ON d.id=c.delivery_id LEFT JOIN profiles p ON p.user_id=c.rider_id ORDER BY c.created_at DESC LIMIT 300`).all();
  res.json({collections:rows.map(r=>({...r,outstanding:Math.max(0,Number(r.amount)-Number(r.remitted_amount)-Number(r.offset_amount))}))});
});
router.post('/finance/cash-collections/:id/remit',requireAuth,requirePermission('finance.manage'),async (req, res) => {
  const reference=String(req.body?.reference||'').trim();
  if(reference.length<3||reference.length>120)return res.status(400).json({error:'Enter the receipt or transfer reference for the remittance.'});
  let amount;try{amount=nairaToKobo(req.body?.amount||0);}catch{return res.status(400).json({error:'Enter a valid amount.'});}
  let out;
  try{
    out=await db.transaction(async()=>{
      const c=await db.prepare('SELECT * FROM rider_cash_collections WHERE id=? FOR UPDATE').get(req.params.id);
      if(!c)throw Object.assign(new Error('Cash record not found.'),{status:404});
      const offset=Number((await db.prepare('SELECT COALESCE(SUM(amount),0) total FROM rider_cash_offsets WHERE cash_collection_id=?').get(c.id)).total);
      const outstanding=Number(c.amount)-Number(c.remitted_amount)-offset;
      if(amount<=0||amount>outstanding)throw Object.assign(new Error(outstanding>0?`Enter an amount up to ${formatKobo(outstanding)}.`:'Nothing is outstanding on this record.'),{status:409});
      await db.prepare('UPDATE rider_cash_collections SET remitted_amount=remitted_amount+?,remittance_reference=?,remitted_at=now(),remitted_by=? WHERE id=?').run(amount,reference,req.user.id,c.id);
      await db.prepare('INSERT INTO financial_ledger (id,reference,type,amount,related_id,related_type,description) VALUES (?,?,?,?,?,?,?)').run(id(),ref('LED-REMIT'),'rider_cash_remitted',amount,c.id,'rider_cash_collection',`Cash remitted (${reference})`);
      return {c,outstanding:outstanding-amount};
    })();
  }catch(error){if(error?.status)return res.status(error.status).json({error:error.message});throw error;}
  await audit(req.user,'finance.cash_remitted','rider_cash_collection',out.c.id,{remitted:Number(out.c.remitted_amount)},{remitted:Number(out.c.remitted_amount)+amount,reference},null,req.ip);
  await notify(out.c.rider_id,'Cash remittance recorded',`${formatKobo(amount)} received (${reference}).${out.outstanding?` ${formatKobo(out.outstanding)} still to remit.`:''}`,'finance',out.c.id);
  res.json({outstanding:out.outstanding,message:'Remittance recorded.'});
});

router.get('/finance/payments',requireAuth,requirePermission('finance.read'),async (_req, res) => res.json({payments:await db.prepare('SELECT * FROM payments ORDER BY created_at DESC LIMIT 300').all()}));

export default router;
