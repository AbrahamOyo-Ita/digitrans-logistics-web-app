import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PGlite} from '@electric-sql/pglite';
import {createApp,bodyParser} from './native-http.js';
import {configurePostgresForTests,closePostgres} from './postgres.js';
import {resetSupabaseAdminForTests} from './supabase.js';
import customerRouter from './routes/customer.js';
import operationsRouter from './routes/operations.js';
import commonRouter from './routes/common.js';
import riderRouter from './routes/rider.js';
import financeRouter from './routes/finance.js';
import {reconcileMarketRunSpend} from '../shared/market-run-flow.js';
import {code128Values,code128Modules,code128Svg,CODE128_PATTERNS} from '../shared/barcode.js';
import {encodeSessionMeta,decodeSessionMeta,sessionLimitReason,enforceSessionLimits,SESSION_ABSOLUTE_MS,ADMIN_IDLE_MS} from './session-limits.js';
import {deliveryCodeMatches,generateDeliveryCode} from './rider-operations.js';

const root=fileURLToPath(new URL('..',import.meta.url));
const ids={customer:'11111111-1111-4111-8111-111111111111',other:'22222222-2222-4222-8222-222222222222',rider:'33333333-3333-4333-8333-333333333333',admin:'66666666-6666-4666-8666-666666666666'};
const token=id=>`${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({sub:id,exp:Math.floor(Date.now()/1000)+3600,aal:'aal2',app_metadata:{session_version:'v1'}})).toString('base64url')}.sig`;

test('Market Run overage rule uses integer kobo and a strict 5% threshold',()=>{
  assert.deepEqual(reconcileMarketRunSpend(1000000,1050000),{paid:1000000,actual:1050000,difference:50000,needsApproval:false});
  assert.equal(reconcileMarketRunSpend(1000000,1050001).needsApproval,true);
  assert.equal(reconcileMarketRunSpend(1000000,900000).difference,-100000);
});

test('Code 128 waybill barcodes are structurally valid',()=>{
  // Every symbol is 11 modules with an even bar total; start B, checksum and stop are present.
  for(const p of CODE128_PATTERNS){assert.equal([...p].reduce((a,b)=>a+Number(b),0),11);assert.equal((Number(p[0])+Number(p[2])+Number(p[4]))%2,0);}
  const values=code128Values('WB-CAL-88391');
  assert.equal(values[0],104);assert.equal(values.at(-1),106);
  const data=values.slice(1,-2);assert.equal(values.at(-2),data.reduce((s,v,i)=>s+v*(i+1),104)%103);
  const modules=code128Modules('WB-CAL-88391');assert.equal(modules.reduce((a,b)=>a+b,0),(values.length-1)*11+13);
  assert.match(code128Svg('WB-1'),/^<svg[^>]+aria-label="Barcode WB-1"/);
  assert.throws(()=>code128Values(''));assert.throws(()=>code128Values('é'));
});

test('sessions end after 7 days, administrators after 2 idle hours, and polling is not activity',async()=>{
  const env={SUPABASE_SERVICE_ROLE_KEY:'sb_secret_session_test_key'};
  const prev=process.env.SUPABASE_SERVICE_ROLE_KEY;process.env.SUPABASE_SERVICE_ROLE_KEY=env.SUPABASE_SERVICE_ROLE_KEY;
  try{
    const now=Date.now(),meta=encodeSessionMeta({start:now,seen:now});
    assert.deepEqual(decodeSessionMeta(meta),{start:now,seen:now});
    assert.equal(decodeSessionMeta(meta.replace(/.$/,c=>c==='A'?'B':'A')),null,'tampered metadata is rejected');
    assert.equal(sessionLimitReason({start:now-SESSION_ABSOLUTE_MS-1,seen:now},'customer',now),'absolute');
    assert.equal(sessionLimitReason({start:now-1000,seen:now-ADMIN_IDLE_MS-1},'super_admin',now),'idle');
    assert.equal(sessionLimitReason({start:now-1000,seen:now-ADMIN_IDLE_MS-1},'customer',now),null,'customers are not idle-limited');
    const roleToken=role=>`x.${Buffer.from(JSON.stringify({app_metadata:{role}})).toString('base64url')}.y`;
    const run=async({role,seenAgo,background=false})=>{
      const cookies=[],cleared=[],revoked=[];
      const req={cookies:{session:roleToken(role),session_meta:encodeSessionMeta({start:now-seenAgo-5000,seen:now-seenAgo})},headers:background?{'x-digitrans-background':'1'}:{},get(h){return this.headers[h.toLowerCase()];}};
      const res={cookie:(n,v)=>cookies.push([n,v]),clearCookie:n=>cleared.push(n),setHeader(){}};
      let nexted=false;await enforceSessionLimits({now:()=>now,revoke:async t=>revoked.push(t)})(req,res,()=>{nexted=true;});
      return {nexted,cookies,cleared,revoked,session:req.cookies.session};
    };
    const idle=await run({role:'super_admin',seenAgo:ADMIN_IDLE_MS+1});
    assert.equal(idle.session,'');assert.ok(idle.cleared.includes('session'));assert.equal(idle.revoked.length,1);assert.ok(idle.nexted);
    const polled=await run({role:'super_admin',seenAgo:5*60*1000,background:true});
    assert.equal(polled.cookies.length,0,'background polling does not refresh activity');
    const active=await run({role:'super_admin',seenAgo:5*60*1000});
    assert.equal(active.cookies[0][0],'session_meta','real activity refreshes the idle clock');
  }finally{if(prev===undefined)delete process.env.SUPABASE_SERVICE_ROLE_KEY;else process.env.SUPABASE_SERVICE_ROLE_KEY=prev;}
});

test('delivery codes are 4 digits and compared in constant time',()=>{
  for(let i=0;i<50;i++)assert.match(generateDeliveryCode(),/^\d{4}$/);
  assert.equal(deliveryCodeMatches('0423','0423'),true);assert.equal(deliveryCodeMatches('0423',' 04 23'),true);
  assert.equal(deliveryCodeMatches('0423','423'),false);assert.equal(deliveryCodeMatches(null,'0000'),false);
});

test('PRD flows: Market Run reconciliation, dispatch window, pickup proof, delivery code, cash on delivery, escalation',async t=>{
  const prev={url:process.env.SUPABASE_URL,key:process.env.SUPABASE_SERVICE_ROLE_KEY,fetch:globalThis.fetch};
  process.env.SUPABASE_URL='http://127.0.0.1:54322';process.env.SUPABASE_SERVICE_ROLE_KEY='sb_secret_test_prd_flows_key_1';resetSupabaseAdminForTests();
  globalThis.fetch=async(url,o={})=>{
    if(String(url).startsWith('http://127.0.0.1:54322/auth/v1/user')){const tk=String(o?.headers?.Authorization||o?.headers?.authorization||'').replace(/^Bearer\s+/i,'');const p=JSON.parse(Buffer.from(tk.split('.')[1],'base64url'));return new Response(JSON.stringify({id:p.sub,email:`${p.sub}@t.test`,app_metadata:{session_version:'v1'},factors:[{id:'factor-1',factor_type:'totp',status:'verified'}]}),{status:200,headers:{'content-type':'application/json'}});}
    return prev.fetch(url,o);
  };
  const pg=new PGlite();
  await pg.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    CREATE SCHEMA storage;CREATE TABLE storage.buckets(id text PRIMARY KEY,name text NOT NULL,public boolean NOT NULL DEFAULT false,file_size_limit bigint,allowed_mime_types text[]);
    CREATE TABLE storage.objects(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),bucket_id text NOT NULL,name text NOT NULL);`);
  for(const f of (await fs.readdir(path.join(root,'supabase/migrations'))).sort())await pg.exec(await fs.readFile(path.join(root,'supabase/migrations',f),'utf8'));
  await pg.exec(await fs.readFile(path.join(root,'supabase/seed.sql'),'utf8'));
  const run=async(q,v=[])=>{const r=await pg.query(q,v);return {rows:r.rows||[],rowCount:r.affectedRows??r.rows?.length??0};};
  configurePostgresForTests({client:{query:run,async connect(){return {query:run,release(){}};},async end(){await pg.close();}}});
  const app=createApp();app.use(bodyParser());for(const r of [customerRouter,operationsRouter,commonRouter,riderRouter,financeRouter])app.use('/api',r);
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const base=`http://127.0.0.1:${server.address().port}/api`;
  t.after(async()=>{globalThis.fetch=prev.fetch;process.env.SUPABASE_URL=prev.url;process.env.SUPABASE_SERVICE_ROLE_KEY=prev.key;resetSupabaseAdminForTests();await new Promise(r=>server.close(r));await closePostgres();});
  for(const [role,id] of [['customer',ids.customer],['customer',ids.other],['rider',ids.rider],['super_admin',ids.admin]]){
    await pg.query('INSERT INTO auth.users(id) VALUES($1)',[id]);
    await pg.query('INSERT INTO public.users(id,email,role,status) VALUES($1,$2,$3,$4)',[id,`${id}@t.test`,role,'active']);
    await pg.query('INSERT INTO public.profiles(user_id,full_name) VALUES($1,$2)',[id,role]);
  }
  await pg.query(`INSERT INTO public.riders(user_id,vehicle_type,approval_status,availability,bank_name,bank_account_name,bank_account_number) VALUES($1,'bicycle','approved','available','Test Bank','Rider One','0123456789')`,[ids.rider]);
  await pg.query(`INSERT INTO public.rider_agreements(id,rider_id,version) VALUES('agr-1',$1,'1.0')`,[ids.rider]);
  const call=async(who,p,body,method)=>{const r=await prev.fetch(base+p,{method:method||(body?'POST':'GET'),headers:{Cookie:`session=${token(ids[who])}`,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json().catch(()=>({}))};};
  const q1=async(sql,v=[])=>(await pg.query(sql,v)).rows[0];

  // ---- Market Run: expenses only during paid shopping, receipts required, actual total locked, overage approval.
  const created=await call('customer','/market-runs',{contactName:'Ada Obi',contactPhone:'08030001111',deliveryLocation:'Marian Road',budgetEstimate:20000,items:[{name:'Rice',quantity:2,unit:'kg'}]});
  assert.equal(created.status,201);
  const runId=(await call('customer','/market-runs')).data.marketRuns[0].id;
  assert.equal((await call('admin',`/ops/market-runs/${runId}/expenses`,{itemName:'Rice',amount:5000})).status,409,'no expenses before paid shopping');
  await call('admin',`/ops/market-runs/${runId}/estimate`,{estimatedItemsCost:10000,serviceFee:1500});
  await call('customer',`/market-runs/${runId}/approve`,{approved:true,expectedTotal:1150000});
  await pg.query(`INSERT INTO public.payments(id,reference,user_id,market_run_id,amount,status) VALUES('pay-mr','PAY-MR-1',$1,$2,1150000,'successful')`,[ids.customer,runId]);
  for(const s of ['agent_assigned','shopping_in_progress'])assert.equal((await call('admin',`/ops/market-runs/${runId}/status`,{status:s,reason:'x'})).status,200,s);
  const e1=await call('admin',`/ops/market-runs/${runId}/expenses`,{itemName:'Rice 5kg',amount:8000});
  assert.equal(e1.status,201);
  assert.equal((await q1('SELECT status FROM market_runs WHERE id=$1',[runId])).status,'awaiting_expense_review');
  assert.equal((await call('admin',`/ops/market-runs/${runId}/status`,{status:'expense_approved'})).status,409,'pending expenses block locking');
  assert.equal((await call('admin',`/finance/market-expenses/${e1.data.id}/decision`,{status:'approved'})).status,409,'receipt required before approval');
  await pg.query("UPDATE market_run_expenses SET receipt_path='u/r.jpg' WHERE id=$1",[e1.data.id]);
  const e2=await call('admin',`/ops/market-runs/${runId}/expenses`,{itemName:'Palm oil',amount:3000});
  await pg.query("UPDATE market_run_expenses SET receipt_path='u/r2.jpg' WHERE id=$1",[e2.data.id]);
  for(const e of [e1,e2])assert.equal((await call('admin',`/finance/market-expenses/${e.data.id}/decision`,{status:'approved'})).status,200);
  assert.equal(Number((await q1('SELECT estimated_items_cost FROM market_runs WHERE id=$1',[runId])).estimated_items_cost),1000000,'the paid estimate is never rewritten');
  // ₦11,000 spent vs ₦10,000 paid = 10% over: customer approval required.
  const lock=await call('admin',`/ops/market-runs/${runId}/status`,{status:'expense_approved'});
  assert.equal(lock.status,202);assert.equal(lock.data.status,'awaiting_overage_approval');assert.equal(lock.data.difference,100000);
  assert.equal((await call('other',`/market-runs/${runId}/overage`,{decision:'approve',expectedOverage:100000})).status,404,'only the owner decides');
  assert.equal((await call('customer',`/market-runs/${runId}/overage`,{decision:'approve',expectedOverage:1})).status,409,'stale amount refused');
  const approved=await call('customer',`/market-runs/${runId}/overage`,{decision:'approve',expectedOverage:100000});
  assert.equal(approved.status,200,JSON.stringify(approved.data));
  const locked=await q1('SELECT status,actual_shopping_total,balance_due,overage_status,actual_locked_at FROM market_runs WHERE id=$1',[runId]);
  assert.equal(locked.status,'expense_approved');assert.equal(Number(locked.actual_shopping_total),1100000);assert.equal(Number(locked.balance_due),100000);assert.equal(locked.overage_status,'approved');assert.ok(locked.actual_locked_at);
  assert.equal((await call('admin',`/ops/market-runs/${runId}/expenses`,{itemName:'Late add',amount:100})).status,409,'a locked total cannot change');
  const custView=(await call('customer','/market-runs')).data.marketRuns.find(m=>m.id===runId);
  assert.equal(custView.expenses.length,2);assert.equal(custView.expenses[0].has_receipt,true);assert.equal(custView.expenses[0].receipt_path,undefined);

  // ---- Delivery: 120-second accept window, pickup photo, delivery code, 25% commission, cash on delivery.
  const booking=await call('customer','/deliveries',{pickupAddress:'14 Marian Road',dropoffAddress:'Unical Malabor',recipientName:'Edem E',recipientPhone:'08031112222',packageCategory:'documents',packageDescription:'Envelope',prohibitedAccepted:'true',pickupZone:'Calabar Municipal',dropoffZone:'Calabar Municipal'});
  assert.equal(booking.status,201,JSON.stringify(booking.data));
  // The simplified form: route, recipient, parcel type, policy. No description, value or vehicle.
  const minimal=await call('customer','/deliveries',{pickupAddress:'2 Ndidem Usang',dropoffAddress:'Watt Market',recipientName:'Ada O',recipientPhone:'08030002222',packageCategory:'Food/Groceries',prohibitedAccepted:'true',pickupZone:'Calabar Municipal',dropoffZone:'Calabar Municipal'});
  assert.equal(minimal.status,201,JSON.stringify(minimal.data));
  assert.equal((await q1('SELECT package_desc FROM deliveries WHERE id=$1',[minimal.data.id])).package_desc,'Food/Groceries');
  const dId=booking.data.id,fee=Number(booking.data.fee);
  const custDetail=(await call('customer',`/deliveries/${dId}`)).data.delivery;
  assert.match(custDetail.delivery_code,/^\d{4}$/,'the customer sees their delivery code');
  assert.equal((await call('other',`/deliveries/${dId}`)).status,404,'another customer cannot open it');
  assert.equal((await call('admin',`/ops/deliveries/${dId}/assign`,{riderId:ids.rider})).status,201);
  await pg.query("UPDATE delivery_assignments SET created_at=now()-interval '3 minutes' WHERE delivery_id=$1",[dId]);
  assert.equal((await call('rider',`/rider/jobs/${dId}/accept`,{})).status,404,'expired assignments cannot be accepted');
  assert.equal((await q1('SELECT status FROM deliveries WHERE id=$1',[dId])).status,'awaiting_assignment','job returned to dispatch');
  assert.equal((await call('admin',`/ops/deliveries/${dId}/assign`,{riderId:ids.rider})).status,201);
  assert.equal((await call('rider',`/rider/jobs/${dId}/accept`,{})).status,200);
  const riderView=(await call('rider',`/deliveries/${dId}`)).data.delivery;
  assert.equal(riderView.delivery_code,null,'the rider never sees the code');
  const step=s=>call('rider',`/rider/jobs/${dId}/status`,{status:s});
  assert.equal((await step('rider_en_route_to_pickup')).status,200);
  assert.equal((await step('arrived_at_pickup')).status,200);
  assert.equal((await step('package_collected')).status,409,'pickup photo required');
  await pg.query("UPDATE deliveries SET pickup_proof_path='r/pickup.jpg',pickup_proof_at=now() WHERE id=$1",[dId]);
  for(const s of ['package_collected','in_transit','arrived_at_destination'])assert.equal((await step(s)).status,200,s);
  assert.equal((await step('delivered')).status,409,'proof required');
  const wrong=custDetail.delivery_code==='0000'?'1111':'0000';
  const bad=await call('rider',`/rider/jobs/${dId}/proof`,{recipientName:'Edem E',code:wrong});
  assert.equal(bad.status,400);assert.match(bad.data.error,/4 attempts left/);
  assert.equal((await call('rider',`/rider/jobs/${dId}/proof`,{recipientName:'Edem E',code:custDetail.delivery_code})).status,201);
  assert.equal((await step('delivered')).status,200);
  assert.equal((await step('delivered')).status,404,'no double completion');
  const earning=await q1('SELECT rider_earnings,digitrans_share FROM rider_earnings WHERE delivery_id=$1',[dId]);
  assert.equal(Number(earning.rider_earnings),Math.round(fee*0.25));assert.equal(Number(earning.rider_earnings)+Number(earning.digitrans_share),fee);
  assert.equal(Number((await q1('SELECT COUNT(*) n FROM rider_earnings WHERE delivery_id=$1',[dId])).n),1);
  // The customer paid the rider in cash: the whole fare is DigiTrans money held by the rider.
  const cash=await call('rider',`/rider/jobs/${dId}/cash-collected`,{});
  assert.equal(cash.status,201,JSON.stringify(cash.data));
  assert.equal(cash.data.cashOwed,fee-Math.round(fee*0.25),'earnings are debited first; the rest is remitted');
  assert.equal((await call('rider',`/rider/jobs/${dId}/cash-collected`,{})).status,409,'cash is recorded once');
  const paid=await q1('SELECT payment_status,payment_method FROM deliveries WHERE id=$1',[dId]);
  assert.deepEqual(paid,{payment_status:'successful',payment_method:'cash'});
  const history=(await call('rider','/rider/history')).data;
  assert.equal(history.availableBalance,0);assert.equal(history.cashOwed,cash.data.cashOwed);
  assert.equal((await call('rider','/rider/withdrawals',{amount:1000})).status,400,'no withdrawal beyond the available balance');
  const cc=(await call('admin','/finance/cash-collections')).data.collections[0];
  assert.equal(cc.outstanding,cash.data.cashOwed);assert.equal(Number(cc.offset_amount),Math.round(fee*0.25));
  assert.equal((await call('admin',`/finance/cash-collections/${cc.id}/remit`,{amount:cc.outstanding/100+1,reference:'RCPT-1'})).status,409,'cannot remit more than owed');
  const remit=await call('admin',`/finance/cash-collections/${cc.id}/remit`,{amount:cc.outstanding/100,reference:'RCPT-1'});
  assert.equal(remit.status,200);assert.equal(remit.data.outstanding,0);
  assert.equal((await call('rider','/rider/history')).data.cashOwed,0);
  const ledger=(await pg.query("SELECT type,amount FROM financial_ledger WHERE related_id IN ($1,$2) ORDER BY created_at",[dId,cc.id])).rows.map(r=>[r.type,Number(r.amount)]);
  assert.deepEqual(ledger.map(r=>r[0]).sort(),['cash_collected_by_rider','digitrans_share','rider_cash_offset','rider_cash_remitted','rider_earning']);
  assert.equal((await call('customer',`/ops/deliveries/${dId}/cash-collected`,{})).status,403,'customers cannot record cash');

  // ---- Support escalation.
  const ticket=await call('customer','/support',{category:'delivery',description:'My parcel arrived damaged and I need a refund please.',relatedId:dId});
  assert.equal(ticket.status,201,JSON.stringify(ticket.data));
  const tId=ticket.data.id||ticket.data.ticket?.id;
  assert.equal((await call('customer',`/support/${tId}/escalate`,{reason:'Please escalate'})).status,403);
  assert.equal((await call('admin',`/support/${tId}/escalate`,{reason:'no'})).status,400);
  assert.equal((await call('admin',`/support/${tId}/escalate`,{reason:'Damaged goods dispute, refund decision needed'})).status,200);
  assert.equal((await call('admin',`/support/${tId}/escalate`,{reason:'Damaged goods dispute, again'})).status,409);
  const escalated=(await call('admin','/support?status=escalated')).data.tickets;
  assert.equal(escalated.length,1);
  const audits=(await pg.query("SELECT action FROM audit_logs WHERE action IN ('market_run.actual_total_locked','delivery.cash_collected','finance.cash_remitted','support.escalated')")).rows.map(r=>r.action).sort();
  assert.deepEqual(audits,['delivery.cash_collected','finance.cash_remitted','market_run.actual_total_locked','support.escalated']);
});
