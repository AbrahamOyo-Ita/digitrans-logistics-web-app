import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {PGlite} from '@electric-sql/pglite';
import {configurePostgresForTests,closePostgres} from './postgres.js';
import db from './db.js';
import {reserveRefund,updateRefundFromProvider,applyRefundWebhook} from './refunds.js';

test('partial refunds reserve Kobo, reject over-refunds, and settle only once',async t=>{
  const pg=new PGlite();
  t.after(async()=>{await closePostgres();});
  await pg.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;
    CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    CREATE SCHEMA storage;CREATE TABLE storage.buckets(id text PRIMARY KEY,name text NOT NULL,public boolean NOT NULL DEFAULT false,file_size_limit bigint,allowed_mime_types text[]);
    CREATE TABLE storage.objects(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),bucket_id text NOT NULL,name text NOT NULL);`);
  for(const name of ['202611160001_initial_schema.sql','202611160002_payment_atomicity.sql','202611300001_kobo_financial_standard.sql','202612050001_payment_reliability.sql'])
    await pg.exec(await readFile(fileURLToPath(new URL(`../supabase/migrations/${name}`,import.meta.url)),'utf8'));
  await pg.exec(`INSERT INTO auth.users(id) VALUES ('20000000-0000-4000-8000-000000000001');
    INSERT INTO public.users(id,email,phone,role,status) VALUES ('20000000-0000-4000-8000-000000000001','refund@example.test','+2348000000010','customer','active');
    INSERT INTO public.payments(id,reference,user_id,amount,provider,status) VALUES ('payment-refund','PAY-REFUND','20000000-0000-4000-8000-000000000001',1000,'paystack','successful');`);
  const query=async(text,values=[])=>{const result=await pg.query(text,values);return {rows:result.rows||[],rowCount:result.affectedRows??result.rows?.length??0};};
  configurePostgresForTests({client:{query,connect:async()=>({query,release(){}}),end:async()=>pg.close()}});
  const payment={id:'payment-refund'};
  const first=await reserveRefund(payment,300,'Partial');
  await assert.rejects(reserveRefund(payment,800,'Too much'),error=>error.status===409);
  const firstResult=await updateRefundFromProvider(first.id,{id:101,reference:'PROVIDER-REF-1',amount:300,currency:'NGN',status:'processed'});
  assert.equal(firstResult.status,'processed');
  assert.equal((await updateRefundFromProvider(first.id,{id:101,reference:'PROVIDER-REF-1',amount:300,currency:'NGN',status:'processed'})).duplicate,true);
  assert.equal(await applyRefundWebhook({id:101,reference:'PROVIDER-REF-1',amount:300,currency:'NGN'},'refund.processed'),true);
  assert.equal((await db.prepare('SELECT status FROM public.payments WHERE id=?').get(payment.id)).status,'successful');
  const second=await reserveRefund(payment,700,'Remainder');
  await updateRefundFromProvider(second.id,{id:102,reference:'PROVIDER-REF-2',amount:700,currency:'NGN',status:'processed'});
  assert.equal((await db.prepare('SELECT status FROM public.payments WHERE id=?').get(payment.id)).status,'refunded');
  assert.equal(Number((await db.prepare("SELECT COUNT(*) total FROM public.financial_ledger WHERE type='customer_refund'").get()).total),2);
});
