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
import {canMoveMarketRun,nextMarketRunStatuses} from '../shared/market-run-flow.js';

const root=fileURLToPath(new URL('..',import.meta.url));
const ids={customer:'11111111-1111-4111-8111-111111111111',admin:'66666666-6666-4666-8666-666666666666'};
const token=id=>`${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({sub:id,exp:Math.floor(Date.now()/1000)+3600,aal:'aal2',app_metadata:{session_version:'v1'}})).toString('base64url')}.sig`;

test('shared Market Run flow gates procurement and terminal states',()=>{
  assert.equal(canMoveMarketRun('approved','agent_assigned'),true);
  assert.equal(canMoveMarketRun('submitted','shopping_in_progress'),false);
  assert.equal(canMoveMarketRun('submitted','awaiting_expense_review'),false);
  assert.deepEqual(nextMarketRunStatuses('delivered'),[]);
  assert.deepEqual(nextMarketRunStatuses('cancelled'),[]);
});

test('Market Run estimate negotiation, locking and payment-gated procurement',async t=>{
  const prev={url:process.env.SUPABASE_URL,key:process.env.SUPABASE_SERVICE_ROLE_KEY,fetch:globalThis.fetch};
  process.env.SUPABASE_URL='http://127.0.0.1:54321';process.env.SUPABASE_SERVICE_ROLE_KEY='sb_secret_test_market_run_key_123';resetSupabaseAdminForTests();
  globalThis.fetch=async(url,o={})=>{
    if(String(url).startsWith('http://127.0.0.1:54321/auth/v1/user')){const tk=String(o?.headers?.Authorization||o?.headers?.authorization||'').replace(/^Bearer\s+/i,'');const p=JSON.parse(Buffer.from(tk.split('.')[1],'base64url'));return new Response(JSON.stringify({id:p.sub,email:`${p.sub}@t.test`,app_metadata:{session_version:'v1'},factors:[{id:'factor-1',factor_type:'totp',status:'verified'}]}),{status:200,headers:{'content-type':'application/json'}});}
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
  const app=createApp();app.use(bodyParser());for(const r of [customerRouter,operationsRouter,commonRouter])app.use('/api',r);
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const base=`http://127.0.0.1:${server.address().port}/api`;
  t.after(async()=>{globalThis.fetch=prev.fetch;process.env.SUPABASE_URL=prev.url;process.env.SUPABASE_SERVICE_ROLE_KEY=prev.key;resetSupabaseAdminForTests();await new Promise(r=>server.close(r));await closePostgres();});
  for(const [role,id] of [['customer',ids.customer],['super_admin',ids.admin]]){
    await pg.query('INSERT INTO auth.users(id) VALUES($1)',[id]);
    await pg.query('INSERT INTO public.users(id,email,role,status) VALUES($1,$2,$3,$4)',[id,`${role}@t.test`,role,'active']);
    await pg.query('INSERT INTO public.profiles(user_id,full_name) VALUES($1,$2)',[id,role]);
  }
  const call=async(who,p,body)=>{const r=await prev.fetch(base+p,{method:body?'POST':'GET',headers:{Cookie:`session=${token(ids[who])}`,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()};};

  const created=await call('customer','/market-runs',{contactName:'Ada Obi',contactPhone:'08030001111',deliveryLocation:'Marian Road',budgetEstimate:20000,items:[{name:'Rice',quantity:2,unit:'kg'}]});
  assert.equal(created.status,201);
  const list=await call('customer','/market-runs');
  const runId=list.data.marketRuns[0].id;
  assert.equal(list.data.marketRuns[0].items[0].name,'Rice');

  // Procurement cannot be skipped to before approval and payment.
  assert.equal((await call('admin',`/ops/market-runs/${runId}/status`,{status:'awaiting_expense_review',reason:'x'})).status,409);

  assert.equal((await call('admin',`/ops/market-runs/${runId}/estimate`,{estimatedItemsCost:40000,serviceFee:2000})).status,200);
  // Customer counters with a lower price and a reason; staff are notified.
  assert.equal((await call('customer',`/market-runs/${runId}/counter`,{reason:'Too short'.slice(0,3)})).status,400);
  assert.equal((await call('customer',`/market-runs/${runId}/counter`,{reason:'Please use the cheaper rice brand',proposedTotal:50000})).status,400);
  const counter=await call('customer',`/market-runs/${runId}/counter`,{reason:'Please use the cheaper rice brand',proposedTotal:38000});
  assert.equal(counter.status,200);assert.equal(counter.data.status,'customer_countered');
  const staffNotes=await call('admin','/notifications?limit=5');
  assert.ok(staffNotes.data.notifications.some(n=>n.title==='Market Run change requested'));
  assert.ok(staffNotes.data.unread>=1);

  // Staff accept the proposal: total becomes the customer's price and the run is approved.
  const accepted=await call('admin',`/ops/market-runs/${runId}/accept-counter`,{});
  assert.equal(accepted.status,200);assert.equal(accepted.data.total,3800000);
  const row=(await pg.query('SELECT status,final_total,estimated_items_cost,service_fee FROM public.market_runs WHERE id=$1',[runId])).rows[0];
  assert.equal(row.status,'approved');assert.equal(Number(row.final_total),3800000);
  assert.equal(Number(row.estimated_items_cost)+Number(row.service_fee),3800000);
  const customerNotes=await call('customer','/notifications');
  assert.ok(customerNotes.data.notifications.some(n=>n.title==='Your price was accepted'));

  // Once approved, the estimate is locked and shopping waits for a verified payment.
  assert.equal((await call('admin',`/ops/market-runs/${runId}/estimate`,{estimatedItemsCost:1,serviceFee:1})).status,409);
  assert.equal((await call('admin',`/ops/market-runs/${runId}/status`,{status:'agent_assigned',reason:'Operations update'})).status,200);
  const blocked=await call('admin',`/ops/market-runs/${runId}/status`,{status:'shopping_in_progress',reason:'Operations update'});
  assert.equal(blocked.status,409);assert.match(blocked.data.error,/payment/i);
  await pg.query(`INSERT INTO public.payments(id,reference,user_id,market_run_id,amount,status) VALUES('pay-mr','PAY-MR',$1,$2,3800000,'successful')`,[ids.customer,runId]);
  assert.equal((await call('admin',`/ops/market-runs/${runId}/status`,{status:'shopping_in_progress',reason:'Operations update'})).status,200);
  // Paid runs cannot be cancelled without a refund, and customers can no longer cancel.
  assert.equal((await call('customer',`/market-runs/${runId}/cancel`,{reason:'changed mind'})).status,409);

  // Approving a stale total is refused.
  const second=await call('customer','/market-runs',{contactName:'Ada Obi',contactPhone:'08030001111',deliveryLocation:'Marian Road',items:[{name:'Salt',quantity:1,unit:'pack'}]});
  const secondId=(await call('customer','/market-runs')).data.marketRuns.find(r=>r.reference===second.data.reference).id;
  await call('admin',`/ops/market-runs/${secondId}/estimate`,{estimatedItemsCost:5000,serviceFee:1000});
  assert.equal((await call('customer',`/market-runs/${secondId}/approve`,{approved:true,expectedTotal:1})).status,409);
  assert.equal((await call('customer',`/market-runs/${secondId}/approve`,{approved:true,expectedTotal:600000})).status,200);
});
