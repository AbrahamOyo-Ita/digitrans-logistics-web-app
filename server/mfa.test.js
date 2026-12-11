import test from 'node:test';
import assert from 'node:assert/strict';
import {mfaStateFor,qrImageSource,startTotpEnrollment,verifyTotpCode,resetMfaFactors,adminMfaRequired} from './mfa.js';

const verified={id:'f1',factor_type:'totp',status:'verified'};
const unverified={id:'f0',factor_type:'totp',status:'unverified'};

test('two-factor state applies only to Super Administrators and Finance Officers and trusts the aal claim',()=>{
  assert.equal(mfaStateFor('customer',{factors:[verified]},'aal1'),null);
  assert.equal(mfaStateFor('rider',{},'aal1'),null);
  assert.equal(mfaStateFor('super_admin',{factors:[]},'aal1',{}),'enroll_required');
  assert.equal(mfaStateFor('finance_officer',{factors:[unverified]},'aal1',{}),'enroll_required');
  assert.equal(mfaStateFor('finance_officer',{factors:[verified]},'aal1'),'challenge_required');
  assert.equal(mfaStateFor('super_admin',{factors:[verified]},undefined),'challenge_required');
  assert.equal(mfaStateFor('super_admin',{factors:[verified]},'aal2'),'verified');
  // Other staff positions sign in with their password, even if they enrolled earlier.
  for(const role of ['ops_officer','rider_manager','vendor_manager','investment_manager']){
    assert.equal(mfaStateFor(role,{factors:[]},'aal1',{}),null,role);
    assert.equal(mfaStateFor(role,{factors:[verified]},'aal1',{}),null,role);
  }
});

test('the recovery switch never skips the challenge for an enrolled administrator',()=>{
  const env={ADMIN_MFA_REQUIRED:'false'};
  assert.equal(adminMfaRequired(env),false);
  assert.equal(adminMfaRequired({}),true);
  assert.equal(mfaStateFor('super_admin',{factors:[]},'aal1',env),'verified');
  assert.equal(mfaStateFor('super_admin',{factors:[verified]},'aal1',env),'challenge_required');
});

test('QR codes are always returned as an image data URL',()=>{
  assert.match(qrImageSource('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),/^data:image\/svg\+xml;base64,/);
  assert.equal(qrImageSource('data:image/svg+xml;utf-8,<svg/>'),'data:image/svg+xml;utf-8,<svg/>');
  assert.throws(()=>qrImageSource('<script>alert(1)</script>'),{status:503});
});

test('verification rejects malformed codes before calling Supabase',async()=>{
  let called=false;
  const deps={listFactors:async()=>{called=true;return [verified];},fetch:async()=>{called=true;}};
  for(const code of ['','12345','1234567','abcdef','12a456'])await assert.rejects(verifyTotpCode({userId:'u',token:'t',code},deps),{status:400});
  assert.equal(called,false);
});

test('verification refuses a factor that does not belong to the user',async()=>{
  await assert.rejects(verifyTotpCode({userId:'u',token:'t',code:'123456',factorId:'someone-elses'},{listFactors:async()=>[verified],fetch:async()=>{throw new Error('must not call');}}),{status:400});
});

test('enrolment removes abandoned factors and refuses a second authenticator',async()=>{
  const deleted=[];
  await assert.rejects(startTotpEnrollment({userId:'u',token:'t'},{listFactors:async()=>[verified],deleteFactor:async()=>{}}),{status:409});
  process.env.SUPABASE_URL??='https://example.supabase.co';
  const fakeFetch=async()=>({ok:true,json:async()=>({id:'new',totp:{qr_code:'<svg></svg>',secret:'ABC',uri:'otpauth://totp/x'}})});
  const out=await startTotpEnrollment({userId:'u',token:'t'},{listFactors:async()=>[unverified],deleteFactor:async(_u,id)=>deleted.push(id),fetch:fakeFetch}).catch(error=>error);
  assert.deepEqual(deleted,['f0']);
  if(!(out instanceof Error))assert.equal(out.factorId,'new');
});

test('a reset removes every factor',async()=>{
  const deleted=[];
  assert.equal(await resetMfaFactors('u',{listFactors:async()=>[verified,unverified],deleteFactor:async(_u,id)=>deleted.push(id)}),2);
  assert.deepEqual(deleted,['f1','f0']);
});
