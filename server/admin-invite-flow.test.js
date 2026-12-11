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
import operationsRouter from './routes/operations.js';
import authRouter from './routes/auth.js';
import {fakeGotrue,jwt} from './fake-gotrue.js';

// End-to-end administrator onboarding through the real routes, with Supabase Auth
// and the email provider faked at the HTTP boundary.
const root=fileURLToPath(new URL('..',import.meta.url));
const SUPA='http://127.0.0.1:54329';

test('Super Administrator invites, cancels, re-invites and onboards a new Super Administrator',async t=>{
  const keys=['SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','RESEND_API_KEY','RESEND_FROM_EMAIL','APP_URL','NODE_ENV'];
  const prev=Object.fromEntries(keys.map(k=>[k,process.env[k]])),realFetch=globalThis.fetch;
  Object.assign(process.env,{SUPABASE_URL:SUPA,SUPABASE_SERVICE_ROLE_KEY:'sb_secret_test_admin_invite_123',RESEND_API_KEY:'re_test',RESEND_FROM_EMAIL:'DigiTrans <hello@example.test>',APP_URL:'https://www.example.test',NODE_ENV:'test'});
  resetSupabaseAdminForTests();
  const gotrue=fakeGotrue();
  globalThis.fetch=async(url,o)=>String(url).startsWith(SUPA)||String(url).startsWith('https://api.resend.com')?gotrue.handle(String(url),o):realFetch(url,o);

  const pg=new PGlite();
  await pg.exec(`CREATE ROLE anon;CREATE ROLE authenticated;CREATE ROLE service_role;CREATE SCHEMA auth;CREATE TABLE auth.users(id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    CREATE SCHEMA storage;CREATE TABLE storage.buckets(id text PRIMARY KEY,name text NOT NULL,public boolean NOT NULL DEFAULT false,file_size_limit bigint,allowed_mime_types text[]);
    CREATE TABLE storage.objects(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),bucket_id text NOT NULL,name text NOT NULL);`);
  for(const f of (await fs.readdir(path.join(root,'supabase/migrations'))).sort())await pg.exec(await fs.readFile(path.join(root,'supabase/migrations',f),'utf8'));
  await pg.exec(await fs.readFile(path.join(root,'supabase/seed.sql'),'utf8'));
  // Invited Supabase users must exist in auth.users for the public.users foreign key.
  const run=async(q,v=[])=>{
    if(/^\s*INSERT INTO public\.users/i.test(q))await pg.query('INSERT INTO auth.users(id) VALUES($1) ON CONFLICT DO NOTHING',[v[0]]);
    const r=await pg.query(q,v);return {rows:r.rows||[],rowCount:r.affectedRows??r.rows?.length??0};
  };
  configurePostgresForTests({client:{query:run,async connect(){return {query:run,release(){}};},async end(){await pg.close();}}});
  const app=createApp();app.use(bodyParser());app.use('/api/auth',authRouter);app.use('/api',operationsRouter);
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const base=`http://127.0.0.1:${server.address().port}/api`;
  t.after(async()=>{globalThis.fetch=realFetch;for(const k of keys){if(prev[k]===undefined)delete process.env[k];else process.env[k]=prev[k];}resetSupabaseAdminForTests();await new Promise(r=>server.close(r));await closePostgres();});

  // The existing Super Administrator (enrolled in 2FA, aal2 session).
  const owner={id:crypto.randomUUID(),email:'owner@example.test',password:'OwnerPassword1!',app_metadata:{role:'super_admin',status:'active',session_version:'v1'},user_metadata:{},factors:[{id:'f1',factor_type:'totp',status:'verified'}]};
  gotrue.users.set(owner.id,owner);
  await pg.query('INSERT INTO auth.users(id) VALUES($1)',[owner.id]);
  await pg.query("INSERT INTO public.users(id,email,role,status) VALUES($1,$2,'super_admin','active')",[owner.id,owner.email]);
  await pg.query("INSERT INTO public.profiles(user_id,full_name) VALUES($1,'Owner')",[owner.id]);
  const ownerCookie=`session=${gotrue.session(owner,'aal2').access_token}`;
  const call=async(p,{method,body,cookie=ownerCookie}={})=>{
    const r=await realFetch(base+p,{method:method||(body?'POST':'GET'),headers:{...(cookie?{Cookie:cookie}:{}),'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
    return {status:r.status,data:await r.json().catch(()=>({})),cookies:r.headers.getSetCookie?.()||[]};
  };
  const linkOf=mail=>new URLSearchParams(new URL(mail.text.match(/https:\/\/\S+/)[0]).hash.slice(1));

  // 1. A typo'd invite is sent, then cancelled; its link stops working.
  const typo=await call('/ops/admin-users',{body:{fullName:'Chief Executive',email:'CEO@Example.test',role:'ops_officer'}});
  assert.equal(typo.status,201,JSON.stringify(typo.data));assert.equal(typo.data.emailSent,true);
  assert.equal(gotrue.emails.length,1);assert.equal(gotrue.emails[0].to,'ceo@example.test');
  const staleLink=linkOf(gotrue.emails[0]);
  assert.equal(staleLink.get('role'),'ops_officer');
  assert.equal((await call('/ops/admin-users',{body:{fullName:'Chief Executive',email:'ceo@example.test',role:'super_admin'}})).status,409,'one open invite per email');
  const cancelled=await call(`/ops/admin-invitations/${typo.data.id}/revoke`,{body:{}});
  assert.equal(cancelled.status,200,JSON.stringify(cancelled.data));
  assert.equal((await call(`/ops/admin-invitations/${typo.data.id}/revoke`,{body:{}})).status,404);
  assert.equal((await call('/ops/admin-users')).data.invitations.length,0);
  const staleAccept=await call('/auth/accept-admin-invite',{cookie:null,body:{invitationId:staleLink.get('invite'),email:staleLink.get('email'),token:staleLink.get('token'),password:'ChiefPassword1!',confirmPassword:'ChiefPassword1!'}});
  assert.equal(staleAccept.status,400,'a cancelled invitation link is refused');

  // 2. The same address is invited again, this time as Super Administrator.
  const invited=await call('/ops/admin-users',{body:{fullName:'Chief Executive',email:'ceo@example.test',role:'super_admin'}});
  assert.equal(invited.status,201,JSON.stringify(invited.data));
  const pending=(await call('/ops/admin-users')).data;
  assert.equal(pending.invitations.length,1);assert.equal(pending.invitations[0].role,'super_admin');
  assert.ok(new Date(pending.invitations[0].expires_at)>new Date());
  assert.ok(!pending.admins.some(a=>a.email==='ceo@example.test'),'pending invitees are not listed as administrators');
  const mail=gotrue.emails.at(-1);assert.match(mail.html,/Super Administrator/);
  const link=linkOf(mail);
  assert.equal(link.get('role'),'super_admin');
  // The invitee cannot sign in before accepting.
  const ceo=[...gotrue.users.values()].find(u=>u.email==='ceo@example.test');
  assert.equal((await call('/auth/login',{cookie:null,body:{email:'ceo@example.test',password:ceo.password}})).status,403);

  // 3. Weak passwords are refused; a strong one activates the account once.
  const accept=password=>call('/auth/accept-admin-invite',{cookie:null,body:{invitationId:link.get('invite'),email:link.get('email'),token:link.get('token'),password,confirmPassword:password}});
  assert.equal((await accept('short')).status,400);
  const accepted=await accept('ChiefPassword1!');
  assert.equal(accepted.status,200,JSON.stringify(accepted.data));
  // Setting the password signs the invitee straight in; 2FA setup follows in the workspace.
  assert.equal(accepted.data.user.role,'super_admin');assert.equal(accepted.data.user.mfa,'enroll_required');
  assert.ok(accepted.cookies.some(c=>c.startsWith('session=')),'accepting an invite opens a session');
  const reopened=await accept('ChiefPassword1!');
  assert.equal(reopened.status,409,'an invitation link works once');
  assert.equal(reopened.data.alreadyAccepted,true);assert.match(reopened.data.error,/already set up/);
  const row=(await pg.query("SELECT role,status FROM public.users WHERE email='ceo@example.test'")).rows[0];
  assert.deepEqual(row,{role:'super_admin',status:'active'});

  // 4. First sign-in: password works, then 2FA enrolment is mandatory before any admin API.
  const login=await call('/auth/login',{cookie:null,body:{email:'ceo@example.test',password:'ChiefPassword1!'}});
  assert.equal(login.status,200,JSON.stringify(login.data));
  assert.equal(login.data.user.role,'super_admin');assert.equal(login.data.user.mfa,'enroll_required');
  const ceoCookie=login.cookies.map(c=>c.split(';')[0]).find(c=>c.startsWith('session='));
  assert.equal((await call('/ops/admin-users',{cookie:ceoCookie})).status,403);
  // After 2FA the new Super Administrator has the full team page.
  ceo.factors=[{id:'f2',factor_type:'totp',status:'verified'}];
  const ceoAal2=`session=${gotrue.session(ceo,'aal2').access_token}`;
  const team=await call('/ops/admin-users',{cookie:ceoAal2});
  assert.equal(team.status,200);assert.equal(team.data.admins.filter(a=>a.role==='super_admin').length,2);

  // 5. Role management: no self-change, other changes sign the target out, and the last Super Administrator stays.
  const ceoId=ceo.id;
  assert.equal((await call(`/ops/admin-users/${owner.id}/role`,{method:'PATCH',body:{role:'ops_officer'}})).status,400);
  const demoted=await call(`/ops/admin-users/${ceoId}/role`,{method:'PATCH',body:{role:'finance_officer'}});
  assert.equal(demoted.status,200,JSON.stringify(demoted.data));
  assert.equal((await call('/ops/admin-users',{cookie:ceoAal2})).status,401,'role change revokes the old session');
  assert.equal((await call(`/ops/admin-users/${ceoId}/role`,{method:'PATCH',body:{role:'super_admin'}})).status,200);
  const audits=(await pg.query("SELECT action FROM public.audit_logs WHERE action LIKE 'admin.%' ORDER BY chain_sequence")).rows.map(r=>r.action);
  for(const action of ['admin.invitation_created','admin.invitation_sent','admin.invitation_revoked','admin.invitation_accepted','admin.role_changed'])assert.ok(audits.includes(action),action);

  // 6. Other positions join with a password only: no authenticator app at any point.
  const opsInvite=await call('/ops/admin-users',{body:{fullName:'Ops Lead',email:'ops@example.test',role:'ops_officer'}});
  assert.equal(opsInvite.status,201,JSON.stringify(opsInvite.data));
  const opsLink=linkOf(gotrue.emails.at(-1));
  const opsAccepted=await call('/auth/accept-admin-invite',{cookie:null,body:{invitationId:opsLink.get('invite'),email:opsLink.get('email'),token:opsLink.get('token'),password:'OpsLeadPassword1!',confirmPassword:'OpsLeadPassword1!'}});
  assert.equal(opsAccepted.status,200,JSON.stringify(opsAccepted.data));
  assert.equal(opsAccepted.data.user.role,'ops_officer');assert.equal(opsAccepted.data.user.mfa,null);
  const opsCookie=opsAccepted.cookies.map(c=>c.split(';')[0]).find(c=>c.startsWith('session='));
  assert.equal((await call('/ops/dashboard',{cookie:opsCookie})).status,200,'the ops officer works straight after accepting');
  const opsLogin=await call('/auth/login',{cookie:null,body:{email:'ops@example.test',password:'OpsLeadPassword1!'}});
  assert.equal(opsLogin.status,200);assert.equal(opsLogin.data.user.mfa,null);
});
