import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PGlite} from '@electric-sql/pglite';
import {createApp,bodyParser} from './native-http.js';
import {configurePostgresForTests,closePostgres} from './postgres.js';
import {resetSupabaseAdminForTests} from './supabase.js';
import authRouter from './routes/auth.js';
import financeRouter from './routes/finance.js';
import paymentsRouter from './routes/payments.js';
import vendorRouter from './routes/vendor.js';
import commonRouter from './routes/common.js';
import {notify} from './auth.js';
import {processSmsOutbox,smsRecipient,smsText} from './sms.js';
import {transferReferenceFor} from './payouts.js';
import {vendorStaffAllows} from './vendor-staff.js';
import {fakeGotrue} from './fake-gotrue.js';

const root=fileURLToPath(new URL('..',import.meta.url));
const SUPA='http://127.0.0.1:54331';

test('vendor staff role limits',()=>{
  for(const role of ['manager','dispatcher','viewer']){
    assert.equal(vendorStaffAllows(role,'GET','/api/vendor/staff'),false,'staff never manage staff');
    assert.equal(vendorStaffAllows(role,'GET','/api/vendor/dashboard'),true);
  }
  assert.equal(vendorStaffAllows('viewer','POST','/api/deliveries'),false);
  assert.equal(vendorStaffAllows('viewer','POST','/api/support'),true);
  assert.equal(vendorStaffAllows('viewer','PATCH','/api/notifications/1/read'),true);
  assert.equal(vendorStaffAllows('dispatcher','POST','/api/deliveries'),true);
  assert.equal(vendorStaffAllows('dispatcher','PATCH','/api/vendor/profile'),false);
  assert.equal(vendorStaffAllows('manager','PATCH','/api/vendor/profile'),true);
});

test('SMS text and recipients, and transfer references, are provider-safe',()=>{
  assert.equal(smsRecipient('08031234567'),'2348031234567');
  assert.equal(smsRecipient('nope'),'');
  assert.ok(smsText('T','x'.repeat(500)).length<=320);
  const ref=transferReferenceFor({id:'w1',reference:'WD-20261209-ABCDEF0123456789'});
  assert.match(ref,/^[a-z0-9_-]{16,50}$/);
  assert.equal(ref,transferReferenceFor({id:'w1',reference:'WD-20261209-ABCDEF0123456789'}),'deterministic, so retries cannot double-pay');
});

test('payouts, SMS, journal, 15-minute reset links and vendor staff work end to end',async t=>{
  const keys=['SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','RESEND_API_KEY','RESEND_FROM_EMAIL','APP_URL','NODE_ENV','PAYSTACK_SECRET_KEY','PAYSTACK_MODE','PAYMENTS_ENABLED','PAYSTACK_TRANSFERS_ENABLED','PAYSTACK_WEBHOOK_SECRET'];
  const prev=Object.fromEntries(keys.map(k=>[k,process.env[k]])),realFetch=globalThis.fetch;
  Object.assign(process.env,{SUPABASE_URL:SUPA,SUPABASE_SERVICE_ROLE_KEY:'sb_secret_test_payouts_staff_1',RESEND_API_KEY:'re_test',RESEND_FROM_EMAIL:'DigiTrans <hello@example.test>',APP_URL:'https://www.example.test',NODE_ENV:'test',
    PAYSTACK_SECRET_KEY:'sk_test_payouts',PAYSTACK_MODE:'test',PAYMENTS_ENABLED:'true',PAYSTACK_TRANSFERS_ENABLED:'true'});
  delete process.env.PAYSTACK_WEBHOOK_SECRET;
  resetSupabaseAdminForTests();
  const gotrue=fakeGotrue(),paystack=[];
  let transferStatus='pending';
  const ok=data=>new Response(JSON.stringify({status:true,message:'ok',data}),{status:200,headers:{'content-type':'application/json'}});
  globalThis.fetch=async(url,o={})=>{
    const u=String(url);
    if(u.startsWith(SUPA)||u.startsWith('https://api.resend.com'))return gotrue.handle(u,o);
    if(u.startsWith('https://api.paystack.co')){
      const p=u.replace('https://api.paystack.co',''),body=o.body?JSON.parse(o.body):null;paystack.push({p,method:o.method||'GET',body});
      if(p==='/transferrecipient')return ok({recipient_code:'RCP_test1'});
      if(p==='/transfer')return ok({transfer_code:'TRF_test1',reference:body.reference,status:transferStatus});
      if(p==='/refund')return ok({id:777,status:'pending',amount:body.amount,currency:'NGN',transaction:{reference:body.transaction}});
      if(p.startsWith('/transfer/verify/'))return ok({status:'success',reference:decodeURIComponent(p.split('/').pop())});
    }
    return realFetch(url,o);
  };
  const pg=new PGlite();
  await pg.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    CREATE SCHEMA storage;CREATE TABLE storage.buckets(id text PRIMARY KEY,name text NOT NULL,public boolean NOT NULL DEFAULT false,file_size_limit bigint,allowed_mime_types text[]);
    CREATE TABLE storage.objects(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),bucket_id text NOT NULL,name text NOT NULL);`);
  for(const f of (await fs.readdir(path.join(root,'supabase/migrations'))).sort())await pg.exec(await fs.readFile(path.join(root,'supabase/migrations',f),'utf8'));
  await pg.exec(await fs.readFile(path.join(root,'supabase/seed.sql'),'utf8'));
  const run=async(q,v=[])=>{
    if(/^\s*INSERT INTO public\.users/i.test(q))await pg.query('INSERT INTO auth.users(id) VALUES($1) ON CONFLICT DO NOTHING',[v[0]]);
    const r=await pg.query(q,v);return {rows:r.rows||[],rowCount:r.affectedRows??r.rows?.length??0};
  };
  configurePostgresForTests({client:{query:run,async connect(){return {query:run,release(){}};},async end(){await pg.close();}}});
  const app=createApp();app.use(bodyParser());app.use('/api/auth',authRouter);for(const r of [financeRouter,paymentsRouter,vendorRouter,commonRouter])app.use('/api',r);
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const base=`http://127.0.0.1:${server.address().port}/api`;
  t.after(async()=>{globalThis.fetch=realFetch;for(const k of keys){if(prev[k]===undefined)delete process.env[k];else process.env[k]=prev[k];}resetSupabaseAdminForTests();await new Promise(r=>server.close(r));await closePostgres();});
  const q1=async(sql,v=[])=>(await pg.query(sql,v)).rows[0];

  const person=async({role,email,phone=null,factors=[]})=>{
    const u={id:crypto.randomUUID(),email,password:'Password1!x',app_metadata:{role,status:'active',session_version:'v1'},user_metadata:{},factors};
    gotrue.users.set(u.id,u);
    await pg.query('INSERT INTO auth.users(id) VALUES($1)',[u.id]);
    await pg.query("INSERT INTO public.users(id,email,phone,role,status) VALUES($1,$2,$3,$4,'active')",[u.id,email,phone,role]);
    await pg.query('INSERT INTO public.profiles(user_id,full_name) VALUES($1,$2)',[u.id,`${role} person`]);
    return {...u,cookie:()=>`session=${gotrue.session(u,'aal2').access_token}`};
  };
  const call=async(who,p,{method,body,cookie}={})=>{
    const r=await realFetch(base+p,{method:method||(body?'POST':'GET'),headers:{...(who||cookie?{Cookie:cookie||who.cookie()}:{}),'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
    return {status:r.status,data:await r.json().catch(()=>({}))};
  };
  const finance=await person({role:'super_admin',email:'finance@example.test',factors:[{id:'f1',factor_type:'totp',status:'verified'}]});
  const rider=await person({role:'rider',email:'rider@example.test',phone:'+2348031112222'});

  // ---- SMS: queued with the notification for time-critical titles only, then sent through Termii.
  await notify(rider.id,'New delivery assignment','Pick up at 14 Marian Road within 2 minutes.','delivery','d1');
  await notify(rider.id,'Profile updated','Nothing urgent.','info');
  const queued=(await pg.query('SELECT * FROM sms_outbox')).rows;
  assert.equal(queued.length,1);assert.equal(queued[0].phone,'2348031112222');assert.match(queued[0].message,/^DigiTrans: New delivery assignment\./);
  const termii=[];const config={enabled:true,apiKey:'TL_test',senderId:'DigiTrans',channel:'dnd',baseUrl:'https://termii.test'};
  const down=await processSmsOutbox({config,fetchImpl:async()=>new Response(JSON.stringify({message:'Insufficient balance'}),{status:400})});
  assert.deepEqual([down.sent,down.failed],[0,1]);
  const failedRow=await q1('SELECT status,attempts,last_error,next_attempt_at>now() later FROM sms_outbox');
  assert.equal(failedRow.status,'failed');assert.equal(failedRow.attempts,1);assert.equal(failedRow.later,true,'retries back off');
  await pg.query('UPDATE sms_outbox SET next_attempt_at=now()');
  const sent=await processSmsOutbox({config,fetchImpl:async(url,o)=>{termii.push({url,body:JSON.parse(o.body)});return new Response(JSON.stringify({message_id:'M123',message:'Successfully Sent'}),{status:200});}});
  assert.equal(sent.sent,1);assert.equal(termii[0].url,'https://termii.test/api/sms/send');
  assert.deepEqual([termii[0].body.to,termii[0].body.from,termii[0].body.channel],['2348031112222','DigiTrans','dnd']);
  assert.equal((await q1('SELECT status,provider_reference FROM sms_outbox')).provider_reference,'M123');
  assert.equal((await processSmsOutbox({config:{...config,enabled:false}})).configured,false,'off unless configured');

  // ---- Paystack payout for an approved rider withdrawal.
  await pg.query(`INSERT INTO riders(user_id,vehicle_type,approval_status,availability,bank_name,bank_account_name,bank_account_number) VALUES($1,'bicycle','approved','available','GTBank','Rider One','0123456789')`,[rider.id]);
  await pg.query(`INSERT INTO deliveries(id,reference,pickup_address,dropoff_address,recipient_name,recipient_phone,status,fee) VALUES('del-1','DT-1','A','B','R','0803','delivered',200000)`);
  await pg.query(`INSERT INTO rider_earnings(id,rider_id,delivery_id,eligible_fee,commission_pct,rider_earnings,digitrans_share,reference) VALUES('earn-1',$1,'del-1',200000,25,150000,50000,'ERN-1')`,[rider.id]);
  await pg.query(`INSERT INTO withdrawal_requests(id,rider_id,amount,destination_account,status,reference) VALUES('wd-1',$1,150000,'GTBank 0123456789','approved','WD-20261209-ABCDEF0123456789')`,[rider.id]);
  await pg.query(`INSERT INTO rider_withdrawal_items(withdrawal_id,earnings_id,amount) VALUES('wd-1','earn-1',150000)`);
  assert.equal((await call(finance,'/finance/payouts/config')).data.paystackTransfers,true);
  const unverified=await call(finance,'/finance/withdrawals/wd-1/transfer',{method:'POST'});
  assert.equal(unverified.status,409,'a verified bank account is required');assert.equal(paystack.length,0);
  await pg.query(`UPDATE riders SET bank_code='058',bank_verified_at=now() WHERE user_id=$1`,[rider.id]);
  const started=await call(finance,'/finance/withdrawals/wd-1/transfer',{method:'POST'});
  assert.equal(started.status,200,JSON.stringify(started.data));assert.equal(started.data.status,'processing');
  const transferCall=paystack.find(c=>c.p==='/transfer');
  assert.deepEqual([transferCall.body.amount,transferCall.body.recipient,transferCall.body.source],[150000,'RCP_test1','balance']);
  assert.equal((await q1('SELECT paystack_recipient_code FROM riders WHERE user_id=$1',[rider.id])).paystack_recipient_code,'RCP_test1');
  assert.equal((await call(finance,'/finance/withdrawals/wd-1/transfer',{method:'POST'})).status,409,'cannot start twice');
  assert.equal((await call(finance,'/finance/withdrawals/wd-1/status',{body:{status:'paid',payoutReference:'x',verified:true}})).status,409,'manual moves blocked mid-transfer');
  // Paystack webhook confirms success; the legacy HMAC signs with the secret key.
  const event=JSON.stringify({event:'transfer.success',data:{reference:transferCall.body.reference,status:'success',transfer_code:'TRF_test1'}});
  const hook=async raw=>(await realFetch(`${base}/payments/paystack/webhook`,{method:'POST',headers:{'Content-Type':'application/json','x-paystack-signature':crypto.createHmac('sha512','sk_test_payouts').update(raw).digest('hex')},body:raw})).status;
  assert.equal(await hook(event),200);assert.equal(await hook(event),200,'replays are harmless');
  const paid=await q1("SELECT w.status,e.settlement_status FROM withdrawal_requests w JOIN rider_withdrawal_items i ON i.withdrawal_id=w.id JOIN rider_earnings e ON e.id=i.earnings_id WHERE w.id='wd-1'");
  assert.deepEqual([paid.status,paid.settlement_status],['paid','paid']);
  assert.equal(Number((await q1("SELECT COUNT(*) n FROM financial_ledger WHERE type='rider_withdrawal_transfer'")).n),1,'one ledger entry despite the replay');
  assert.ok(await q1("SELECT 1 FROM notifications WHERE user_id=$1 AND title='Withdrawal paid'",[rider.id]));
  assert.ok(await q1("SELECT 1 FROM sms_outbox WHERE user_id=$1 AND message LIKE 'DigiTrans: Withdrawal paid%'",[rider.id]),'payout SMS queued');
  // A later reversal restores the balance and posts the reversing entry.
  assert.equal(await hook(JSON.stringify({event:'transfer.reversed',data:{reference:transferCall.body.reference,status:'reversed'}})),200);
  assert.equal((await q1("SELECT status FROM withdrawal_requests WHERE id='wd-1'")).status,'failed');
  assert.equal((await q1("SELECT settlement_status FROM rider_earnings WHERE id='earn-1'")).settlement_status,'pending');
  assert.equal(Number((await q1("SELECT amount FROM financial_ledger WHERE type='rider_withdrawal_reversed'")).amount),150000);

  // ---- Double-entry journal: every ledger row posts a balanced pair; the trial balance agrees.
  await pg.query(`INSERT INTO financial_ledger(id,reference,type,amount,related_type) VALUES('l1','PAY-1','customer_payment',200000,'payment'),('l2','ERN-L1','rider_earning',150000,'delivery'),('l3','ERN-L2','digitrans_share',50000,'delivery'),('l4','ODD-1','something_new',-700,'x')`);
  const tb=await call(finance,'/finance/trial-balance');
  assert.equal(tb.status,200);assert.equal(tb.data.balanced,true);assert.equal(tb.data.unpostedEntries,0);
  assert.equal(tb.data.totals.debit,tb.data.totals.credit);
  const acct=Object.fromEntries(tb.data.accounts.map(a=>[a.account,a.balance]));
  assert.equal(acct.customer_receipts,0,'customer receipts clear fully into rider payable and revenue');
  assert.equal(acct.rider_payable,-150000,'the paid-then-reversed transfer nets to zero; the earning leaves ₦1,500 owed to the rider (a credit)');
  assert.equal(acct.cash_paystack,200000,'the reversed transfer returned to the Paystack balance');
  await assert.rejects(pg.query("UPDATE financial_journal SET debit=debit+1 WHERE id=(SELECT min(id) FROM financial_journal)"),'the journal is append-only');

  // ---- Payment detail and dashboard refunds.
  const customer=await person({role:'customer',email:'buyer@example.test',phone:'+2348035550000'});
  const stranger=await person({role:'customer',email:'stranger@example.test'});
  await pg.query(`INSERT INTO deliveries(id,reference,pickup_address,dropoff_address,recipient_name,recipient_phone,status,fee,customer_id) VALUES('del-2','DT-2','Marian Rd','Unical','R','0803','cancelled',100000,$1)`,[customer.id]);
  await pg.query(`INSERT INTO payments(id,reference,user_id,delivery_id,amount,provider,provider_ref,status) VALUES('pay-1','PAY-REF-1',$1,'del-2',100000,'paystack','PAY-REF-1','successful')`,[customer.id]);
  const detail=await call(finance,'/payments/pay-1');
  assert.equal(detail.status,200,JSON.stringify(detail.data));
  assert.deepEqual([detail.data.payment.purpose.type,detail.data.payment.purpose.reference,detail.data.payment.refundable,detail.data.payment.canRefund],['delivery','DT-2',100000,true]);
  assert.equal(detail.data.payment.payer.email,'buyer@example.test');
  const own=await call(customer,'/payments/PAY-REF-1');
  assert.equal(own.status,200,'customers open their own payment by reference');assert.equal(own.data.payment.canRefund,false,'customers cannot refund');
  assert.equal((await call(stranger,'/payments/pay-1')).status,404,'other customers cannot see it');
  assert.equal((await call(customer,'/payments/pay-1/refund',{body:{amount:100}})).status,403);
  const partial=await call(finance,'/payments/pay-1/refund',{body:{amount:400,reason:'Overcharged / price correction'}});
  assert.equal(partial.status,201,JSON.stringify(partial.data));
  assert.equal(paystack.find(c=>c.p==='/refund').body.amount,40000);
  const after=(await call(finance,'/payments/pay-1')).data.payment;
  assert.deepEqual([after.refundInFlight,after.refundable,after.refunds.length],[40000,60000,1]);
  assert.equal((await call(finance,'/payments/pay-1/refund',{body:{amount:700,reason:'x'}})).status,409,'cannot refund more than remains');
  assert.ok(await q1("SELECT 1 FROM notifications WHERE user_id=$1 AND title='Refund on its way'",[customer.id]),'the customer is told');

  // ---- 15-minute, single-use password reset links.
  const resetToken='tok-'+crypto.randomBytes(8).toString('hex'),digest=v=>crypto.createHash('sha256').update(v).digest('hex');
  const forgot=await call(null,'/auth/forgot-password',{body:{identifier:'rider@example.test'}});
  assert.equal(forgot.status,200);
  const issued=await q1('SELECT EXTRACT(EPOCH FROM expires_at-created_at)::int secs FROM password_reset_requests WHERE user_id=$1',[rider.id]);
  assert.ok(Math.abs(issued.secs-900)<=5,'forgot-password records a 15-minute link');
  assert.ok(gotrue.emails.some(e=>/15 minutes/.test(e.text||'')),'the email states the 15-minute window');
  const body=token=>({email:'rider@example.test',token,password:'NewPassword1!',confirmPassword:'NewPassword1!'});
  await pg.query(`INSERT INTO password_reset_requests(token_digest,user_id,expires_at) VALUES($1,$2,now()-interval '1 minute')`,[digest(resetToken),rider.id]);
  assert.equal((await call(null,'/auth/reset-password',{body:body(resetToken)})).status,400,'expired after 15 minutes even if Supabase would still accept it');
  assert.equal((await call(null,'/auth/reset-password',{body:body('never-issued')})).status,400);
  // A real issued link works once.
  const live=[...gotrue.users.values()].find(u=>u.email==='rider@example.test');
  const linkRes=await gotrue.handle(`${SUPA}/auth/v1/admin/generate_link`,{method:'POST',body:JSON.stringify({type:'recovery',email:live.email})});
  const hashed=(await linkRes.json()).hashed_token;
  await pg.query(`INSERT INTO password_reset_requests(token_digest,user_id,expires_at) VALUES($1,$2,now()+interval '15 minutes')`,[digest(hashed),rider.id]);
  assert.equal((await call(null,'/auth/reset-password',{body:{...body(hashed),email:'other@example.test'}})).status,400,'bound to the account it was sent to');
  const reset=await call(null,'/auth/reset-password',{body:body(hashed)});
  assert.equal(reset.status,200,JSON.stringify(reset.data));
  assert.equal(live.password,'NewPassword1!');
  assert.equal((await call(null,'/auth/reset-password',{body:body(hashed)})).status,400,'single use');
  assert.equal(Number((await q1('SELECT COUNT(*) n FROM password_reset_requests WHERE user_id=$1 AND used_at IS NULL',[rider.id])).n),0,'a completed reset retires every outstanding link');

  // ---- Vendor staff: invite, accept, act inside the owner's account within role limits, revoke.
  const owner=await person({role:'vendor',email:'owner@shop.test',phone:'+2348039990000'});
  await pg.query(`INSERT INTO vendors(user_id,business_name,contact_person,approval_status) VALUES($1,'Ada Foods','Ada','approved')`,[owner.id]);
  const invited=await call(owner,'/vendor/staff',{body:{fullName:'Bola Dispatcher',email:'Bola@Shop.test',role:'viewer'}});
  assert.equal(invited.status,201,JSON.stringify(invited.data));assert.equal(invited.data.emailSent,true);
  const mail=gotrue.emails.at(-1);assert.match(mail.subject,/Ada Foods/);
  const link=new URL(mail.text.match(/https:\/\/www\.example\.test\/vendor\/invite#\S+/)[0]),params=new URLSearchParams(link.hash.slice(1));
  assert.equal(params.get('email'),'bola@shop.test');
  assert.equal((await call(owner,'/vendor/staff',{body:{fullName:'Xavier',email:'rider@example.test',role:'viewer'}})).status,409,'existing accounts cannot be pulled in');
  const accept=body=>call(null,'/auth/accept-vendor-invite',{body});
  const acceptBody={memberId:params.get('invite'),email:params.get('email'),token:params.get('token'),password:'StaffPass1!',confirmPassword:'StaffPass1!'};
  assert.equal((await accept({...acceptBody,token:'wrong'})).status,400);
  const accepted=await accept(acceptBody);assert.equal(accepted.status,200,JSON.stringify(accepted.data));
  assert.equal((await accept(acceptBody)).status,400,'invite links work once');
  const staffUser=[...gotrue.users.values()].find(u=>u.email==='bola@shop.test');
  assert.equal(staffUser.password,'StaffPass1!');
  const staff={cookie:()=>`session=${gotrue.session(staffUser,'aal1').access_token}`};
  const me=await call(staff,'/auth/me');
  assert.equal(me.data.user.vendor_staff.role,'viewer');assert.equal(me.data.user.business_name,'Ada Foods');assert.equal(me.data.user.approval_status,'approved');
  const dash=await call(staff,'/vendor/dashboard');assert.equal(dash.status,200,'staff see the owner business');
  assert.equal((await call(staff,'/vendor/staff')).status,403,'staff cannot manage staff');
  assert.equal((await call(staff,'/vendor/bulk-deliveries',{body:{rows:[]}})).status,403,'viewers cannot book');
  assert.equal((await call(owner,`/vendor/staff/${params.get('invite')}`,{method:'PATCH',body:{role:'dispatcher'}})).status,200);
  assert.notEqual((await call(staff,'/vendor/bulk-deliveries',{body:{rows:[]}})).status,403,'dispatchers may book');
  assert.equal((await call(staff,'/vendor/profile',{method:'PATCH',body:{businessName:'Hijack'}})).status,403,'dispatchers cannot edit the business profile');
  const audit=await q1("SELECT actor_id,actor_role FROM audit_logs WHERE action='vendor.staff_role_changed'");
  assert.equal(audit.actor_id,owner.id);
  assert.equal((await call(staff,`/vendor/staff/${params.get('invite')}`,{method:'PATCH',body:{status:'revoked'}})).status,403);
  const revoked=await call(owner,`/vendor/staff/${params.get('invite')}`,{method:'PATCH',body:{status:'revoked'}});
  assert.equal(revoked.status,200);
  assert.equal((await call(null,'/vendor/dashboard',{cookie:`session=${gotrue.session(staffUser,'aal1').access_token}`})).status,401,'revoked staff are signed out');
  const list=(await call(owner,'/vendor/staff')).data.staff;assert.equal(list[0].status,'revoked');
  const again=await call(owner,'/vendor/staff',{body:{fullName:'Bola Dispatcher',email:'bola@shop.test',role:'dispatcher'}});
  assert.equal(again.status,201,'a removed staff member can be invited again');
});
