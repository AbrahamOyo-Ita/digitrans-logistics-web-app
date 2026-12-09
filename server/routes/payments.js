import {asyncRouter} from '../async-router.js';
import crypto from 'crypto';
import db from '../db.js';
import { requireAuth, requireRole, requirePermission, userHasPermission, audit, notify } from '../auth.js';
import {formatKobo} from '../../shared/money.js';
import {initializePaystackPayment,settleVerifiedPayment,verifyPaystackPayment,verifyPaystackWebhook,paymentsAvailable,reference} from '../payments.js';
import {applyFailedPaystackPayment} from '../payment-rpc.js';
import {reserveRefund,updateRefundFromProvider,applyRefundWebhook,reconcileRefund} from '../refunds.js';
import {refundPaystackPayment} from '../payments.js';
import {completeWithdrawalTransfer} from '../payouts.js';
import {parseDateRange,parsePagination,parseSearchQuery} from '../query-filters.js';
import {flushTransactionalEmailOutboxBestEffort} from '../email-outbox.js';
import {logger} from '../logger.js';
import {nairaToKobo} from '../../shared/money.js';

const router=asyncRouter();
const id=()=>crypto.randomUUID();

router.get('/payments/availability',(_req,res)=>res.json({available:paymentsAvailable(),currency:'NGN'}));

router.post('/payments/initiate',requireAuth,requireRole('customer','student','vendor','investor'),async(req,res)=>{
  if(!paymentsAvailable())return res.status(503).json({error:'Online payments are temporarily unavailable. Please try again later.'});
  const type=String(req.body?.serviceType||''),recordId=String(req.body?.recordId||'');
  let owner=null,amount=0,relation={};
  if(type==='delivery'){
    const d=await db.prepare('SELECT * FROM deliveries WHERE id=?').get(recordId);if(!d)return res.status(404).json({error:'Delivery not found.'});
    if(d.customer_id!==req.user.id&&d.vendor_id!==req.user.id)return res.status(404).json({error:'Delivery not found.'});
    // A delivery stays payable until it is cancelled or fails, so a customer is
    // never left unable to settle a fare once a rider has been assigned.
    if(d.payment_status==='successful')return res.status(409).json({error:'This delivery has already been paid.'});
    if(['cancelled','delivery_failed','returned'].includes(d.status))return res.status(409).json({error:'This delivery is not awaiting payment.'});
    owner=d.customer_id||d.vendor_id;amount=d.fee;relation={delivery_id:d.id};
  }else if(type==='waybill'){
    const w=await db.prepare('SELECT * FROM waybills WHERE id=?').get(recordId);if(!w||w.customer_id!==req.user.id)return res.status(404).json({error:'Waybill not found.'});
    if(w.payment_status==='successful')return res.status(409).json({error:'This waybill has already been paid.'});
    if(!['parcel_received','awaiting_payment'].includes(w.status))return res.status(409).json({error:'Payment becomes available after operations confirms parcel intake.'});
    owner=w.customer_id;amount=w.fee;relation={waybill_id:w.id};
  }else if(type==='market_run'){
    const m=await db.prepare('SELECT * FROM market_runs WHERE id=?').get(recordId);if(!m||m.customer_id!==req.user.id)return res.status(404).json({error:'Market Run not found.'});
    if(!['approved','agent_assigned'].includes(m.status)||!m.final_total)return res.status(409).json({error:'Approve the final Market Run estimate before payment.'});
    owner=m.customer_id;amount=m.final_total;relation={market_run_id:m.id};
  }else if(type==='investment'){
    const a=await db.prepare('SELECT * FROM investment_applications WHERE id=?').get(recordId);if(!a||a.investor_id!==req.user.id)return res.status(404).json({error:'Investment application not found.'});
    if(a.status!=='approved')return res.status(409).json({error:'Only approved investment applications can be funded.'});
    owner=a.investor_id;amount=a.amount;relation={investment_application_id:a.id};
  }else return res.status(400).json({error:'Unsupported payment service.'});
  if(!Number.isSafeInteger(amount)||amount<=0)return res.status(400).json({error:'This record has no payable amount.'});
  const active=await db.prepare(`SELECT * FROM payments WHERE user_id=? AND status IN ('pending','initiated','successful','under_review') AND (delivery_id=? OR waybill_id=? OR market_run_id=? OR investment_application_id=?) ORDER BY created_at DESC LIMIT 1`).get(owner,relation.delivery_id||'',relation.waybill_id||'',relation.market_run_id||'',relation.investment_application_id||'');
  if(active?.status==='successful')return res.status(409).json({error:'Payment has already been verified.',reference:active.reference});
  if(active?.status==='under_review')return res.status(409).json({error:'This payment requires finance review. Contact DigiTrans support before trying again.',reference:active.reference});
  if(active?.status==='initiated'&&active.authorization_url){
    if(Number(active.amount)!==Number(amount))return res.status(409).json({error:'The price changed during checkout. Contact DigiTrans support before trying again.',reference:active.reference});
    return res.json({reference:active.reference,authorizationUrl:active.authorization_url,accessCode:active.access_code,amount:active.amount,currency:'NGN',reused:true});
  }
  if(active?.status==='initiated'||active?.status==='pending')return res.status(409).json({error:'A payment attempt is already in progress. Wait a moment and try again.',reference:active.reference});
  const paymentId=id(),paymentRef=reference(),idempotency=String(req.get('Idempotency-Key')||req.body?.idempotencyKey||crypto.randomUUID()).slice(0,120);
  let payment={id:paymentId,reference:paymentRef,user_id:owner,amount,provider:'paystack',...relation};
  try{
    await db.prepare(`INSERT INTO payments (id,reference,user_id,delivery_id,waybill_id,market_run_id,investment_application_id,amount,provider,status,idempotency_key)
      VALUES (?,?,?,?,?,?,?,?,?,'pending',?)`).run(paymentId,paymentRef,owner,relation.delivery_id||null,relation.waybill_id||null,relation.market_run_id||null,relation.investment_application_id||null,amount,'paystack',idempotency);
  }catch(e){if(String(e.message).includes('UNIQUE'))return res.status(409).json({error:'This payment request has already been submitted.'});throw e;}
  const email=(await db.prepare('SELECT email FROM users WHERE id=?').get(owner))?.email;
  const callbackUrl=process.env.PAYMENT_CALLBACK_URL||`${process.env.APP_URL||`${req.protocol}://${req.get('host')}`}/payment/return`;
  try{
    const checkout=await initializePaystackPayment({payment,email,callbackUrl});
    res.status(201).json({reference:paymentRef,authorizationUrl:checkout.authorization_url,accessCode:checkout.access_code,amount,currency:'NGN'});
  }catch(e){
    const localStatus=e.status===400?'failed':'pending';
    await db.prepare("UPDATE payments SET status=?,updated_at=now() WHERE id=? AND status='pending'").run(localStatus,paymentId);
    res.status(e.status||502).json({error:e.status===400?e.message:'Payment initiation could not be confirmed. This attempt is being checked; please do not start another payment yet.'});
  }
});

router.get('/payments/verify/:reference',requireAuth,async(req,res)=>{
  const p=await db.prepare('SELECT * FROM payments WHERE reference=? OR provider_ref=?').get(req.params.reference,req.params.reference);
  const canReadAll=await userHasPermission(req.user,'finance.read');
  if(!p||p.user_id!==req.user.id&&!canReadAll)return res.status(404).json({error:'Payment not found.'});
  try{
    const result=await verifyPaystackPayment(req.params.reference);
    await flushTransactionalEmailOutboxBestEffort();
    res.json(result);
  }catch(e){res.status(e.status||502).json({error:e.status?e.message:'Payment verification could not be completed. Please retry shortly.'});}
});
router.get('/payments',requireAuth,async (req, res) => {
  const canReadAll=await userHasPermission(req.user,'finance.read');
  const status=String(req.query.status||'').trim(),search=parseSearchQuery(req.query.search);
  const focus=String(req.query.focus||'').trim().slice(0,120)||null;
  let from=null,to=null;
  try{({from,to}=parseDateRange(req.query));}catch(error){return res.status(error.status||400).json({error:error.message});}
  if(status&&!['pending','initiated','successful','under_review','failed','cancelled','reversed','refunded'].includes(status))return res.status(400).json({error:'Choose a supported payment status.'});
  const statusFilter=status||null,scopeAll=canReadAll?1:0;
  const {page,limit,offset}=parsePagination(req.query,{defaultLimit:50,maxLimit:100});
  const total=Number((await db.prepare(`SELECT COUNT(*) total FROM public.payments
    WHERE (? = 1 OR user_id = ?)
      AND (CAST(? AS text) IS NULL OR status = ?)
      AND (CAST(? AS text) IS NULL OR reference ILIKE ? OR provider_ref ILIKE ?)
      AND (CAST(? AS date) IS NULL OR created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR created_at < (CAST(? AS date) + INTERVAL '1 day'))
      AND (CAST(? AS text) IS NULL OR id = ? OR reference = ?)`).get(scopeAll,req.user.id,statusFilter,statusFilter,search,search,search,from,from,to,to,focus,focus,focus))?.total||0);
  const rows=await db.prepare(`SELECT id,reference,amount,provider,status,created_at,updated_at FROM public.payments
    WHERE (? = 1 OR user_id = ?)
      AND (CAST(? AS text) IS NULL OR status = ?)
      AND (CAST(? AS text) IS NULL OR reference ILIKE ? OR provider_ref ILIKE ?)
      AND (CAST(? AS date) IS NULL OR created_at >= CAST(? AS date))
      AND (CAST(? AS date) IS NULL OR created_at < (CAST(? AS date) + INTERVAL '1 day'))
      AND (CAST(? AS text) IS NULL OR id = ? OR reference = ?)
    ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(scopeAll,req.user.id,statusFilter,statusFilter,search,search,search,from,from,to,to,focus,focus,focus,limit,offset);
  res.json({payments:rows,page,pages:Math.ceil(total/limit),total,countOnPage:rows.length});
});

// One payment with what it paid for, the payer, its refunds and how much can still be refunded.
router.get('/payments/:id',requireAuth,async(req,res)=>{
  const canReadAll=await userHasPermission(req.user,'finance.read');
  const payment=await db.prepare(`SELECT id,reference,provider_ref,user_id,delivery_id,waybill_id,market_run_id,investment_id,investment_application_id,amount,provider,status,created_at,updated_at
    FROM public.payments WHERE (id=? OR reference=?) AND (? = 1 OR user_id = ?)`).get(req.params.id,req.params.id,canReadAll?1:0,req.user.id);
  if(!payment)return res.status(404).json({error:'Payment not found.'});
  const purpose=payment.delivery_id?{type:'delivery',label:'Delivery',...await db.prepare('SELECT id,reference,pickup_address,dropoff_address,recipient_name,status FROM public.deliveries WHERE id=?').get(payment.delivery_id)}
    :payment.market_run_id?{type:'market_run',label:'Market Run',...await db.prepare('SELECT id,reference,delivery_location,status FROM public.market_runs WHERE id=?').get(payment.market_run_id)}
    :payment.waybill_id?{type:'waybill',label:'Intercity waybill',...await db.prepare('SELECT id,reference,waybill_number,status FROM public.waybills WHERE id=?').get(payment.waybill_id)}
    :payment.investment_application_id||payment.investment_id?{type:'investment',label:'Investment funding',id:payment.investment_application_id||payment.investment_id}
    :{type:'other',label:'Payment'};
  const payer=payment.user_id?await db.prepare('SELECT p.full_name,u.email,u.phone,u.role FROM public.users u LEFT JOIN public.profiles p ON p.user_id=u.id WHERE u.id=?').get(payment.user_id):null;
  const refunds=await db.prepare('SELECT id,reference,amount,reason,status,created_at FROM public.refunds WHERE payment_id=? ORDER BY created_at DESC').all(payment.id);
  const sum=list=>refunds.filter(r=>list.includes(r.status)).reduce((t,r)=>t+Number(r.amount),0);
  const refunded=sum(['processed','successful']),inFlight=sum(['requested','pending','processing']);
  const refundable=payment.status==='successful'&&payment.provider==='paystack'?Math.max(0,Number(payment.amount)-refunded-inFlight):0;
  const canRefund=refundable>0&&await userHasPermission(req.user,'finance.manage');
  delete payment.user_id;
  res.json({payment:{...payment,purpose,payer,refunds,refunded,refundInFlight:inFlight,refundable,canRefund}});
});

router.post('/payments/:id/refund',requireAuth,requirePermission('finance.manage'),async(req,res)=>{
  const payment=await db.prepare("SELECT * FROM public.payments WHERE id=? AND provider='paystack'").get(req.params.id);
  if(!payment)return res.status(404).json({error:'Payment not found.'});
  if(payment.status!=='successful')return res.status(409).json({error:'Only successfully verified Paystack payments can be refunded.'});
  let requested;try{requested=req.body?.amount===undefined?Number(payment.amount):nairaToKobo(req.body.amount);}catch{return res.status(400).json({error:'Refund amount must be a positive Naira amount.'});}
  if(!Number.isSafeInteger(requested)||requested<=0)return res.status(400).json({error:'Refund amount must be a positive Naira amount.'});
  const providerReference=payment.provider_ref||payment.reference;
  let reservation;
  try{reservation=await reserveRefund(payment,requested,String(req.body?.reason||'').trim().slice(0,500));}
  catch(error){return res.status(error.status||503).json({error:error.status?error.message:'The refund could not be reserved.'});}
  let providerRefund;
  try{providerRefund=await refundPaystackPayment({providerReference,amount:requested,customerNote:req.body?.customerNote,merchantNote:req.body?.merchantNote});}
  catch(error){
    logger.error('payments.paystack_refund_uncertain',{requestId:req.requestId,refundId:reservation.id,error});
    return res.status(503).json({error:'The refund outcome is being reviewed. Do not submit it again.',refundId:reservation.id});
  }
  let outcome;
  try{
    outcome=await updateRefundFromProvider(reservation.id,providerRefund);
  }catch(error){
    logger.error('payments.paystack_refund_record_failed',{requestId:req.requestId,refundId:reservation.id,error});
    return res.status(503).json({error:'Paystack accepted the refund, but DigiTrans needs to reconcile it. Do not submit it again.',refundId:reservation.id});
  }
  await audit(req.user,'payment.refund_requested','payment',payment.id,{status:payment.status},{status:outcome.status,amount:requested,refundId:reservation.id},String(req.body?.reason||'Paystack refund'),req.ip);
  if(payment.user_id)await notify(payment.user_id,'Refund on its way',`A refund of ${formatKobo(requested)} for payment ${payment.reference} has been sent to Paystack. Banks usually credit it within 3–10 working days.`,'payment',payment.id).catch(()=>{});
  res.status(201).json({paymentId:payment.id,refundId:reservation.id,amount:requested,status:outcome.status});
});

router.post('/payments/reconcile',requireAuth,requirePermission('finance.manage'),async(req,res)=>{
  const minutes=Math.min(1440,Math.max(5,Number(req.body?.olderThanMinutes)||15));
  const payments=await db.prepare("SELECT id,reference,status FROM public.payments WHERE provider='paystack' AND status IN ('pending','initiated','failed') AND created_at<now()-(? * interval '1 minute') ORDER BY created_at ASC LIMIT 50").all(minutes);
  const refunds=await db.prepare("SELECT id,payment_id,provider_id FROM public.refunds WHERE status IN ('pending','processing') AND provider_id IS NOT NULL AND created_at<now()-(? * interval '1 minute') ORDER BY created_at ASC LIMIT 50").all(minutes);
  const result={checked:0,errors:0};
  for(const payment of payments){
    try{await verifyPaystackPayment(payment.reference);result.checked++;}
    catch(error){
      // A 'pending' row whose initialize call never reached Paystack is unknown to
      // Paystack (400/404). It would otherwise block new checkouts for that order forever.
      if(payment.status==='pending'&&[400,404].includes(error.providerStatus)){
        await db.prepare("UPDATE public.payments SET status='cancelled',updated_at=now() WHERE id=? AND status='pending'").run(payment.id);
        result.checked++;continue;
      }
      result.errors++;logger.warn('payments.reconciliation_failed',{reference:payment.reference,error});
    }
  }
  for(const refund of refunds){try{await reconcileRefund(refund);result.checked++;}catch(error){result.errors++;logger.warn('payments.refund_reconciliation_failed',{refundId:refund.id,error});}}
  res.json(result);
});

router.post('/payments/refunds/:id/reconcile',requireAuth,requirePermission('finance.manage'),async(req,res)=>{
  const refund=await db.prepare('SELECT id,payment_id,provider_id FROM public.refunds WHERE id=?').get(req.params.id);
  if(!refund)return res.status(404).json({error:'Refund not found.'});
  try{res.json(await reconcileRefund(refund,req.body?.providerId||refund.provider_id));}
  catch(error){res.status(error.status||502).json({error:error.status===400?error.message:'Refund verification could not be completed.'});}
});

router.post('/payments/paystack/webhook',async(req,res)=>{
  const raw=Buffer.isBuffer(req.rawBody)?req.rawBody:Buffer.from('');
  if(!verifyPaystackWebhook(raw,{modern:req.get('paystack-signature'),legacy:req.get('x-paystack-signature')}))return res.status(401).send('Invalid signature');
  let event;try{event=JSON.parse(raw.toString('utf8'));}catch{return res.status(400).send('Invalid event');}
  const data=event?.data,providerStatus=String(data?.status||'').toLowerCase();
  if(['refund.pending','refund.processing','refund.processed','refund.failed'].includes(String(event.event||''))){
    try{return (await applyRefundWebhook(data,event.event))?res.status(200).json({received:true}):res.status(503).json({received:true,reconciled:false});}
    catch(error){logger.error('payments.refund_webhook_failed',{requestId:req.requestId,error});return res.status(503).json({received:true,reconciled:false});}
  }
  if(['transfer.success','transfer.failed','transfer.reversed'].includes(String(event.event||''))){
    try{await completeWithdrawalTransfer({reference:data?.reference,providerStatus:String(event.event).split('.')[1],reason:data?.reason||data?.failures||null});return res.status(200).json({received:true});}
    catch(error){logger.error('payments.transfer_webhook_failed',{requestId:req.requestId,error});return res.status(503).json({received:true,reconciled:false});}
  }
  if(!data?.reference||!['charge.success','charge.failed','charge.abandoned'].includes(String(event.event||'')))return res.status(200).json({received:true});
  const payment=await db.prepare('SELECT * FROM public.payments WHERE reference=? OR provider_ref=?').get(data.reference,data.reference);
  if(!payment)return res.status(200).json({received:true});
  try{
    if(event.event==='charge.success'&&providerStatus==='success'){
      await settleVerifiedPayment(payment,data,null,raw);
      await flushTransactionalEmailOutboxBestEffort();
    }else if(['failed','abandoned'].includes(providerStatus)){
      await applyFailedPaystackPayment({paymentId:payment.id,providerData:data,rawPayload:raw});
    }else return res.status(200).json({received:true});
    res.status(200).json({received:true});
  }catch(error){
    logger.error('payments.paystack_webhook_reconciliation_failed',{requestId:req.requestId,error});
    const status=Number(error?.status)||503;
    res.status(status>=500?503:status).json({received:true,reconciled:false});
  }
});

export default router;
