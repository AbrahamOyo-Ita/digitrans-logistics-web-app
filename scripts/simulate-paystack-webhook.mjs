// Test-only local webhook delivery. Never calls Paystack or a non-local host.
import crypto from 'node:crypto';

const [urlText,reference,amountText,status='success']=process.argv.slice(2);
const url=new URL(urlText||'http://127.0.0.1:3000/api/payments/paystack/webhook');
if(!['localhost','127.0.0.1','::1'].includes(url.hostname)||url.pathname!=='/api/payments/paystack/webhook')throw new Error('Only a local Paystack webhook URL is allowed.');
if(process.env.PAYSTACK_MODE!=='test'||!String(process.env.PAYSTACK_SECRET_KEY||'').startsWith('sk_test_'))throw new Error('Set PAYSTACK_MODE=test and a test secret key.');
const amount=Number(amountText);
if(!reference||!Number.isSafeInteger(amount)||amount<=0||!['success','failed','abandoned'].includes(status))throw new Error('Usage: node --env-file=.env scripts/simulate-paystack-webhook.mjs [local-url] REFERENCE AMOUNT_KOBO [success|failed|abandoned]');
const body=JSON.stringify({event:`charge.${status}`,data:{id:123456789,reference,amount,currency:'NGN',status}});
const headers={'content-type':'application/json'};
if(String(process.env.PAYSTACK_WEBHOOK_SECRET||'').startsWith('whsec_')){
  const timestamp=Math.floor(Date.now()/1000);
  const signature=crypto.createHmac('sha512',process.env.PAYSTACK_WEBHOOK_SECRET).update(`${timestamp}.`).update(body).digest('hex');
  headers['paystack-signature']=`t=${timestamp},v1=whk_local:${signature}`;
}else headers['x-paystack-signature']=crypto.createHmac('sha512',process.env.PAYSTACK_SECRET_KEY).update(body).digest('hex');
const response=await fetch(url,{method:'POST',headers,body});
console.log(JSON.stringify({status:response.status,accepted:response.ok}));
if(!response.ok)process.exitCode=1;
