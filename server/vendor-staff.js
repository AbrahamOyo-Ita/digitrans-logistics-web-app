import crypto from 'node:crypto';
import db from './db.js';
import {authError,revokeAllSessions,audit} from './auth.js';
import {createSupabaseUserClient,getSupabaseAdmin} from './supabase.js';

// PRD 6.5: a vendor business can add staff logins. Staff sign in with their own
// email and password but work inside the owner's business account.
export const VENDOR_STAFF_ROLES={
  manager:'Manager — books deliveries, pays, and manages the business profile',
  dispatcher:'Dispatcher — books and tracks deliveries and pays for them',
  viewer:'Viewer — read-only access to deliveries, statements and invoices',
};
export const VENDOR_STAFF_INVITE_HOURS=24;
const digest=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
const randomPassword=()=>`${crypto.randomBytes(32).toString('base64url')}Aa1!`;

/** The active staff membership for a user, or null for owners and everyone else. */
export async function activeVendorMembership(userId){
  return await db.prepare("SELECT m.*,v.business_name FROM public.vendor_members m JOIN public.vendors v ON v.user_id=m.vendor_id WHERE m.user_id=? AND m.status='active'").get(userId)||null;
}

// Paths are relative to /api. Viewers may still read everything, manage their own
// notifications and raise support requests.
const VIEWER_WRITABLE=[/^\/notifications(\/|$)/,/^\/support(\/|$)/];
const OWNER_ONLY=[/^\/vendor\/staff(\/|$)/];
const MANAGER_ONLY=[/^\/vendor\/profile(\/|$)/,/^\/vendor\/documents(\/|$)/];

/** Whether a staff member's role allows this request. */
export function vendorStaffAllows(staffRole,method,path){
  const p=String(path||'').replace(/^\/api(?=\/)/,'').split('?')[0];
  if(OWNER_ONLY.some(rx=>rx.test(p)))return false;
  const reading=['GET','HEAD','OPTIONS'].includes(String(method||'GET').toUpperCase());
  if(reading)return true;
  if(staffRole==='manager')return true;
  if(staffRole==='dispatcher')return !MANAGER_ONLY.some(rx=>rx.test(p));
  return VIEWER_WRITABLE.some(rx=>rx.test(p));
}

/**
 * Lets an active staff member act inside the owner's account. The returned user
 * keeps the staff member's own identity in `staff`, which the audit trail records.
 */
export async function actAsVendorOwner(user){
  if(user?.role!=='vendor')return {user};
  const owner=await db.prepare('SELECT 1 FROM public.vendors WHERE user_id=?').get(user.id);
  if(owner)return {user};
  const membership=await activeVendorMembership(user.id);
  if(!membership)return {forbidden:true};
  const parent=await db.prepare("SELECT status FROM public.users WHERE id=?").get(membership.vendor_id);
  if(parent?.status!=='active')return {forbidden:true};
  return {user:{...user,id:membership.vendor_id,staff:{id:user.id,role:membership.role,email:user.email,full_name:user.full_name,memberId:membership.id}}};
}

function inviteUrl(origin,{member,token}){
  const url=new URL('/vendor/invite',origin);
  url.hash=new URLSearchParams({invite:member.id,email:member.email,token,business:member.business_name||''}).toString();
  return url.href;
}

async function provisionAuthUser({email,fullName,existingUserId}){
  const admin=getSupabaseAdmin();
  let authUser;
  if(existingUserId){
    const lookup=await admin.auth.admin.getUserById(existingUserId);
    if(lookup.error||!lookup.data?.user)throw Object.assign(new Error('This staff invitation could not be prepared.'),{status:503});
    const {data,error}=await admin.auth.admin.updateUserById(existingUserId,{password:randomPassword(),email_confirm:true,
      user_metadata:{...(lookup.data.user.user_metadata||{}),full_name:fullName},
      app_metadata:{...(lookup.data.user.app_metadata||{}),role:'vendor',status:'invited',session_version:crypto.randomUUID()}});
    if(error)throw authError(error);
    authUser=data.user;
  }else{
    const {data,error}=await admin.auth.admin.createUser({email,password:randomPassword(),email_confirm:true,
      user_metadata:{full_name:fullName},app_metadata:{role:'vendor',status:'invited',session_version:crypto.randomUUID()}});
    if(error)throw authError(error);
    authUser=data.user;
  }
  const link=await admin.auth.admin.generateLink({type:'recovery',email});
  const token=link.data?.properties?.hashed_token;
  if(link.error||!token){
    if(!existingUserId){try{await admin.auth.admin.deleteUser(authUser.id);}catch{}}
    throw Object.assign(new Error('Supabase Auth did not return an invitation link.'),{status:503});
  }
  return {authUser,token};
}

/** Creates (or re-sends) a staff invitation. Returns the member row and the link. */
export async function inviteVendorStaff({owner,email,fullName,role,origin,ip}){
  const address=String(email||'').trim().toLowerCase(),name=String(fullName||'').trim();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)||address.length>180)throw Object.assign(new Error('Enter a valid email address.'),{status:400});
  if(name.length<2||name.length>100)throw Object.assign(new Error('Enter the staff member’s full name.'),{status:400});
  if(!VENDOR_STAFF_ROLES[role])throw Object.assign(new Error('Choose manager, dispatcher or viewer.'),{status:400});
  if(address===String(owner.email||'').toLowerCase())throw Object.assign(new Error('You are already the owner of this account.'),{status:400});
  const business=await db.prepare('SELECT business_name FROM public.vendors WHERE user_id=?').get(owner.id);
  if(!business)throw Object.assign(new Error('Only the business owner can invite staff.'),{status:403});
  const existingUser=await db.prepare('SELECT id FROM public.users WHERE lower(email)=?').get(address);
  const existingMember=existingUser?await db.prepare('SELECT * FROM public.vendor_members WHERE user_id=?').get(existingUser.id):null;
  if(existingUser&&(!existingMember||existingMember.vendor_id!==owner.id))throw Object.assign(new Error('This email already has a DigiTrans account. Ask them to use a different work email.'),{status:409});
  if(existingMember?.status==='active')throw Object.assign(new Error('This person is already on your team.'),{status:409});
  const {authUser,token}=await provisionAuthUser({email:address,fullName:name,existingUserId:existingUser?.id});
  const memberId=existingMember?.id||crypto.randomUUID();
  const expiresAt=new Date(Date.now()+VENDOR_STAFF_INVITE_HOURS*3600_000).toISOString();
  try{
    await db.transaction(async()=>{
      if(existingMember){
        await db.prepare("UPDATE public.users SET status='pending_verification',updated_at=now() WHERE id=?").run(authUser.id);
        await db.prepare('UPDATE public.profiles SET full_name=?,updated_at=now() WHERE user_id=?').run(name,authUser.id);
        await db.prepare("UPDATE public.vendor_members SET full_name=?,role=?,status='invited',token_digest=?,token_expires_at=?,invited_by=?,updated_at=now() WHERE id=?").run(name,role,digest(token),expiresAt,owner.id,memberId);
      }else{
        await db.prepare("INSERT INTO public.users(id,email,phone,role,status,email_verified) VALUES (?,?,NULL,'vendor','pending_verification',0)").run(authUser.id,address);
        await db.prepare('INSERT INTO public.profiles(user_id,full_name) VALUES (?,?) ON CONFLICT (user_id) DO UPDATE SET full_name=EXCLUDED.full_name').run(authUser.id,name);
        await db.prepare("INSERT INTO public.vendor_members(id,vendor_id,user_id,email,full_name,role,status,token_digest,token_expires_at,invited_by) VALUES (?,?,?,?,?,?,'invited',?,?,?)").run(memberId,owner.id,authUser.id,address,name,role,digest(token),expiresAt,owner.id);
      }
    })();
  }catch(error){
    if(!existingUser){try{await getSupabaseAdmin().auth.admin.deleteUser(authUser.id);}catch{}}
    throw error;
  }
  await audit(owner,'vendor.staff_invited','vendor_member',memberId,existingMember?{status:existingMember.status}:null,{email:address,role,status:'invited'},null,ip);
  const member={id:memberId,email:address,full_name:name,role,status:'invited',business_name:business.business_name};
  return {member,link:inviteUrl(origin,{member,token})};
}

/** Completes a staff invitation: verifies the one-time token and sets the staff member's password. */
export async function acceptVendorStaffInvite({memberId,email,token,password},{ip}={}){
  const invalid=()=>Object.assign(new Error('This invitation is invalid, expired or already used. Ask the business owner to resend it.'),{status:400});
  const address=String(email||'').trim().toLowerCase(),hashed=String(token||'').trim();
  if(!memberId||!address||!hashed)throw invalid();
  const member=await db.prepare("SELECT * FROM public.vendor_members WHERE id=? AND email=? AND token_digest=? AND status='invited' AND token_expires_at>now()").get(String(memberId),address,digest(hashed));
  if(!member)throw invalid();
  let verification;
  try{verification=await createSupabaseUserClient().auth.verifyOtp({email:address,token_hash:hashed,type:'recovery'});}catch{throw invalid();}
  if(verification.error||verification.data?.user?.id!==member.user_id)throw invalid();
  const admin=getSupabaseAdmin(),lookup=await admin.auth.admin.getUserById(member.user_id);
  if(lookup.error||!lookup.data?.user)throw invalid();
  const {error}=await admin.auth.admin.updateUserById(member.user_id,{password,email_confirm:true,
    app_metadata:{...(lookup.data.user.app_metadata||{}),role:'vendor',status:'active',session_version:crypto.randomUUID()}});
  if(error)throw authError(error);
  const done=await db.transaction(async()=>{
    const claimed=await db.prepare("UPDATE public.vendor_members SET status='active',accepted_at=now(),token_digest=NULL,token_expires_at=NULL,updated_at=now() WHERE id=? AND status='invited' AND token_digest=?").run(member.id,digest(hashed));
    if(claimed.changes!==1)return false;
    await db.prepare("UPDATE public.users SET status='active',email_verified=1,updated_at=now() WHERE id=?").run(member.user_id);
    return true;
  })();
  if(!done)throw invalid();
  await audit({id:member.user_id,role:'vendor',email:address,full_name:member.full_name},'vendor.staff_invite_accepted','vendor_member',member.id,{status:'invited'},{status:'active',role:member.role},null,ip);
  return {email:address,role:member.role};
}

export async function listVendorStaff(ownerId){
  return db.prepare('SELECT id,email,full_name,role,status,created_at,accepted_at,token_expires_at FROM public.vendor_members WHERE vendor_id=? ORDER BY created_at DESC').all(ownerId);
}

export async function updateVendorStaff({owner,memberId,role,status,ip}){
  const member=await db.prepare('SELECT * FROM public.vendor_members WHERE id=? AND vendor_id=?').get(memberId,owner.id);
  if(!member)throw Object.assign(new Error('Staff member not found.'),{status:404});
  if(status==='revoked'){
    if(member.status==='revoked')return member;
    await db.transaction(async()=>{
      await db.prepare("UPDATE public.vendor_members SET status='revoked',token_digest=NULL,token_expires_at=NULL,updated_at=now() WHERE id=?").run(member.id);
      await db.prepare("UPDATE public.users SET status='deactivated',updated_at=now() WHERE id=?").run(member.user_id);
    })();
    try{await revokeAllSessions(member.user_id);}catch{}
    try{
      const admin=getSupabaseAdmin(),lookup=await admin.auth.admin.getUserById(member.user_id);
      if(lookup.data?.user)await admin.auth.admin.updateUserById(member.user_id,{app_metadata:{...(lookup.data.user.app_metadata||{}),status:'revoked',session_version:crypto.randomUUID()}});
    }catch{}
    await audit(owner,'vendor.staff_revoked','vendor_member',member.id,{status:member.status},{status:'revoked'},null,ip);
    return {...member,status:'revoked'};
  }
  if(role){
    if(!VENDOR_STAFF_ROLES[role])throw Object.assign(new Error('Choose manager, dispatcher or viewer.'),{status:400});
    if(member.status==='revoked')throw Object.assign(new Error('Invite this person again to restore their access.'),{status:409});
    await db.prepare('UPDATE public.vendor_members SET role=?,updated_at=now() WHERE id=?').run(role,member.id);
    await audit(owner,'vendor.staff_role_changed','vendor_member',member.id,{role:member.role},{role},null,ip);
    return {...member,role};
  }
  throw Object.assign(new Error('Nothing to change.'),{status:400});
}
