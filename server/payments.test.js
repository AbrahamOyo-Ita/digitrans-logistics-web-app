import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {paystackRequest,refundPaystackPayment,verifyPaystackPayment,verifyPaystackSignature,verifyPaystackWebhook,paymentsAvailable} from './payments.js';
import {nairaToKobo} from '../shared/money.js';
import db from './db.js';

const originalFetch=globalThis.fetch;
const originalSecret=process.env.PAYSTACK_SECRET_KEY;
const originalWebhookSecret=process.env.PAYSTACK_WEBHOOK_SECRET;

test.after(()=>{
  globalThis.fetch=originalFetch;
  if(originalSecret===undefined)delete process.env.PAYSTACK_SECRET_KEY;
  else process.env.PAYSTACK_SECRET_KEY=originalSecret;
  if(originalWebhookSecret===undefined)delete process.env.PAYSTACK_WEBHOOK_SECRET;
  else process.env.PAYSTACK_WEBHOOK_SECRET=originalWebhookSecret;
});

test('Paystack requests use the server secret and return only provider data',async()=>{
  process.env.PAYSTACK_SECRET_KEY='sk_test_payment_hardening';
  let request;
  globalThis.fetch=async(url,options)=>{
    request={url,options};
    return new Response(JSON.stringify({status:true,data:{status:'processed',id:77}}),{status:200,headers:{'content-type':'application/json'}});
  };
  const data=await refundPaystackPayment({providerReference:'PAY-1',amount:25000,customerNote:'Customer refund'});
  assert.deepEqual(data,{status:'processed',id:77});
  assert.equal(request.url,'https://api.paystack.co/refund');
  assert.equal(request.options.headers.Authorization,'Bearer sk_test_payment_hardening');
  assert.deepEqual(JSON.parse(request.options.body),{transaction:'PAY-1',amount:25000,currency:'NGN',customer_note:'Customer refund'});
});

test('Paystack provider errors are normalized without exposing response payloads',async()=>{
  process.env.PAYSTACK_SECRET_KEY='sk_test_payment_hardening';
  globalThis.fetch=async()=>new Response(JSON.stringify({status:false,message:'provider internal detail'}),{status:400});
  await assert.rejects(paystackRequest('/transaction/verify/PAY-1'),error=>error.status===502&&error.message==='Paystack could not complete the request.');
});

test('Paystack webhook signatures require a complete SHA-512 hex digest',async()=>{
  process.env.PAYSTACK_SECRET_KEY='sk_test_payment_hardening';
  const body=Buffer.from('{"event":"charge.success"}');
  const signature=crypto.createHmac('sha512',process.env.PAYSTACK_SECRET_KEY).update(body).digest('hex');
  assert.equal(verifyPaystackSignature(body,signature),true);
  assert.equal(verifyPaystackSignature(body,signature.slice(0,-1)),false);
  assert.equal(verifyPaystackSignature(body,'z'.repeat(128)),false);
});

test('current Paystack webhook signature checks timestamp and raw bytes',()=>{
  process.env.PAYSTACK_WEBHOOK_SECRET='whsec_synthetic_test_only';
  const body=Buffer.from('{"event":"charge.success"}');
  const timestamp=1_800_000_000;
  const digest=crypto.createHmac('sha512',process.env.PAYSTACK_WEBHOOK_SECRET).update(`${timestamp}.`).update(body).digest('hex');
  const modern=`t=${timestamp},v1=whk_test:${digest}`;
  assert.equal(verifyPaystackWebhook(body,{modern},timestamp*1000),true);
  assert.equal(verifyPaystackWebhook(Buffer.from('{}'),{modern},timestamp*1000),false);
  assert.equal(verifyPaystackWebhook(body,{modern},timestamp*1000+301000),false);
  assert.equal(verifyPaystackWebhook(body,{modern:modern.replace(/.$/,'0')},timestamp*1000),false);
  delete process.env.PAYSTACK_WEBHOOK_SECRET;
});

test('webhooks fall back to the legacy secret-key signature when the signing secret is absent',()=>{
  process.env.PAYSTACK_SECRET_KEY='sk_test_payment_hardening';
  delete process.env.PAYSTACK_WEBHOOK_SECRET;
  const body=Buffer.from('{"event":"charge.success"}');
  const legacy=crypto.createHmac('sha512',process.env.PAYSTACK_SECRET_KEY).update(body).digest('hex');
  const modern=`t=1800000000,v1=whk_test:${'a'.repeat(128)}`;
  assert.equal(verifyPaystackWebhook(body,{modern,legacy}),true);
  assert.equal(verifyPaystackWebhook(body,{modern,legacy:'b'.repeat(128)}),false);
  assert.equal(verifyPaystackWebhook(body,{modern}),false);
});

test('payment configuration stays closed without a matching mode and key',()=>{
  assert.equal(paymentsAvailable({PAYSTACK_MODE:'test',PAYSTACK_SECRET_KEY:'sk_live_synthetic'}),false);
  assert.equal(paymentsAvailable({PAYSTACK_MODE:'test',PAYSTACK_SECRET_KEY:'sk_test_synthetic',PAYMENTS_ENABLED:'false'}),false);
  assert.equal(paymentsAvailable({PAYSTACK_MODE:'test',PAYSTACK_SECRET_KEY:'sk_test_synthetic'}),true);
});

test('Naira is converted to an integer Kobo amount',()=>{
  assert.equal(nairaToKobo('12.34'),1234);
  assert.throws(()=>nairaToKobo('not a price'));
});

test('a pending provider response never fulfils a payment',async()=>{
  process.env.PAYSTACK_SECRET_KEY='sk_test_payment_hardening';
  const originalPrepare=db.prepare;
  let reads=0;
  try{
    db.prepare=()=>({get:async()=>{reads++;return {id:'payment-1',reference:'PAY-1',amount:1000,status:'initiated'};}});
    globalThis.fetch=async()=>new Response(JSON.stringify({status:true,data:{reference:'PAY-1',status:'pending',amount:1000,currency:'NGN'}}),{status:200});
    const result=await verifyPaystackPayment('PAY-1');
    assert.equal(result.status,'pending');
    assert.equal(reads,1);
    globalThis.fetch=async()=>new Response(JSON.stringify({status:true,data:{reference:'OTHER',status:'success',amount:1000,currency:'NGN'}}),{status:200});
    await assert.rejects(verifyPaystackPayment('PAY-1'),error=>error.status===409);
    assert.equal(reads,1);
  }finally{db.prepare=originalPrepare;}
});
