import {asyncRouter} from '../async-router.js';
import db from '../db.js';
import {requireAuth,requireRole,audit} from '../auth.js';
import {createDelivery} from './customer.js';
import {flushTransactionalEmailOutboxBestEffort} from '../email-outbox.js';
import {formatKobo} from '../../shared/money.js';
import crypto from 'node:crypto';
import {inviteVendorStaff,listVendorStaff,updateVendorStaff,VENDOR_STAFF_ROLES,VENDOR_STAFF_INVITE_HOURS} from '../vendor-staff.js';
import {isEmailConfigured,sendEmail} from '../email.js';
import {createVendorStaffInviteEmailTemplate} from '../email-templates.js';
import {logger} from '../logger.js';
const router=asyncRouter();
function staffInviteOrigin(req){
  const configured=String(process.env.APP_URL||'').trim();
  return configured?new URL(configured).origin:`${req.protocol}://${req.get('host')}`;
}
router.get('/vendor/staff',requireAuth,requireRole('vendor'),async(req,res)=>{
  res.json({staff:await listVendorStaff(req.user.id),roles:VENDOR_STAFF_ROLES});
});
router.post('/vendor/staff',requireAuth,requireRole('vendor'),async(req,res)=>{
  if(process.env.NODE_ENV==='production'&&!isEmailConfigured())return res.status(503).json({error:'Invitation email is not configured yet.'});
  let result;
  try{result=await inviteVendorStaff({owner:req.user,email:req.body?.email,fullName:req.body?.fullName,role:String(req.body?.role||''),origin:staffInviteOrigin(req),ip:req.ip});}
  catch(error){return res.status(error.status||500).json({error:error.status?error.message:'The invitation could not be created.'});}
  const business=result.member.business_name||'a DigiTrans business';
  if(!isEmailConfigured())return res.status(201).json({member:result.member,emailSent:false,...(process.env.NODE_ENV!=='production'?{debugInviteUrl:result.link}:{})});
  try{
    await sendEmail({to:result.member.email,...createVendorStaffInviteEmailTemplate({name:result.member.full_name,businessName:business,role:result.member.role,actionUrl:result.link,hours:VENDOR_STAFF_INVITE_HOURS}),idempotencyKey:`vendor-staff-${result.member.id}-${crypto.createHash('sha256').update(result.link).digest('hex').slice(0,16)}`});
    res.status(201).json({member:result.member,emailSent:true,message:`Invitation sent to ${result.member.email}.`});
  }catch(error){
    logger.warn('vendor.staff_invite_email_failed',{requestId:req.requestId,status:error?.status||502});
    res.status(202).json({member:result.member,emailSent:false,message:'The invitation was saved but the email could not be sent. Try “Resend”.'});
  }
});
router.patch('/vendor/staff/:id',requireAuth,requireRole('vendor'),async(req,res)=>{
  try{res.json({member:await updateVendorStaff({owner:req.user,memberId:req.params.id,role:req.body?.role?String(req.body.role):null,status:req.body?.status==='revoked'?'revoked':null,ip:req.ip})});}
  catch(error){res.status(error.status||500).json({error:error.status?error.message:'The staff member could not be updated.'});}
});
router.get('/vendor/dashboard',requireAuth,requireRole('vendor'),async (req, res) => {
 const vendor=await db.prepare('SELECT * FROM vendors WHERE user_id=?').get(req.user.id);
 const counts=await db.prepare(`SELECT SUM(CASE WHEN status NOT IN ('delivered','cancelled','returned','delivery_failed') THEN 1 ELSE 0 END) active,SUM(CASE WHEN status='delivered' THEN 1 ELSE 0 END) completed,SUM(CASE WHEN status='awaiting_assignment' THEN 1 ELSE 0 END) awaiting FROM deliveries WHERE vendor_id=?`).get(req.user.id);
 const recent=await db.prepare(`SELECT id,reference,pickup_address,dropoff_address,recipient_name,status,fee,created_at FROM deliveries WHERE vendor_id=? ORDER BY created_at DESC LIMIT 5`).all(req.user.id);
 res.json({vendor:{business_name:vendor?.business_name,category:vendor?.category,contact_person:vendor?.contact_person,business_address:vendor?.business_address,service_location:vendor?.service_location,description:vendor?.description,operating_hours:vendor?.operating_hours,approval_status:vendor?.approval_status,rejection_reason:vendor?.rejection_reason},counts,recent});
});
router.get('/vendor/profile',requireAuth,requireRole('vendor'),async (req, res) => {
 const profile=await db.prepare('SELECT business_name,category,contact_person,business_address,service_location,description,operating_hours,approval_status,rejection_reason FROM vendors WHERE user_id=?').get(req.user.id);
 res.json({profile});
});
router.patch('/vendor/profile',requireAuth,requireRole('vendor'),async (req, res) => {
 const p=await db.prepare('SELECT * FROM vendors WHERE user_id=?').get(req.user.id);if(!p)return res.status(404).json({error:'Business profile not found.'});
 const d=req.body||{},name=String(d.businessName??p.business_name).trim(),contact=String(d.contactPerson??p.contact_person??'').trim(),businessAddress=String(d.businessAddress??p.business_address??'').trim();
 if(name.length<2||contact.length<2||businessAddress.length<4)return res.status(400).json({error:'Business name, contact person and business address are required.'});
 await db.prepare('UPDATE vendors SET business_name=?,category=?,contact_person=?,business_address=?,service_location=?,description=?,operating_hours=? WHERE user_id=?').run(name,String(d.category??p.category??''),contact,businessAddress,String(d.serviceLocation??p.service_location??''),String(d.description??p.description??'').slice(0,1000),String(d.operatingHours??p.operating_hours??''),req.user.id);
 await audit(req.user,'vendor.profile_updated','vendor',req.user.id,p,{business_name:name,category:d.category},null,req.ip);res.json({message:'Business profile saved.'});
});
router.post('/vendor/bulk-deliveries',requireAuth,requireRole('vendor'),async(req,res)=>{
 const items=Array.isArray(req.body?.deliveries)?req.body.deliveries:[],idempotencyKey=String(req.body?.idempotencyKey||'').trim();
 if(!/^[a-zA-Z0-9_-]{8,120}$/.test(idempotencyKey)||items.length<1||items.length>50)return res.status(400).json({error:'Provide 1–50 deliveries and a valid batch identifier.'});
 const prior=await db.prepare('SELECT id,reference,delivery_count FROM public.vendor_delivery_batches WHERE vendor_id=? AND idempotency_key=?').get(req.user.id,idempotencyKey);
 if(prior)return res.json({batch:prior,replayed:true});
 const batchId=crypto.randomUUID(),batchReference=`VB-${new Date().toISOString().slice(0,10).replaceAll('-','')}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
 let created=[];
 try{await db.transaction(async()=>{
   await db.prepare('INSERT INTO public.vendor_delivery_batches (id,vendor_id,reference,idempotency_key,delivery_count) VALUES (?,?,?,?,?)').run(batchId,req.user.id,batchReference,idempotencyKey,items.length);
   for(const body of items){const delivery=await createDelivery({userId:req.user.id,role:'vendor',body:{...body,prohibitedAccepted:true},actor:req.user,channel:'app',deferEmailFlush:true});await db.prepare('UPDATE public.deliveries SET vendor_batch_id=? WHERE id=?').run(batchId,delivery.id);created.push(delivery);}
 });}catch(error){return res.status(error.status||400).json({error:error.message||'The batch could not be created. No deliveries were saved.'});}
 await flushTransactionalEmailOutboxBestEffort();
 res.status(201).json({batch:{id:batchId,reference:batchReference,deliveryCount:created.length,total:created.reduce((sum,item)=>sum+item.fee,0)},deliveries:created});
});
router.get('/vendor/statements/:month',requireAuth,requireRole('vendor'),async(req,res)=>{
 const month=String(req.params.month||'');if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return res.status(400).json({error:'Use a statement month in YYYY-MM format.'});
 const rows=await db.prepare(`SELECT reference,recipient_name,pickup_address,dropoff_address,status,fee,payment_status,created_at FROM public.deliveries WHERE vendor_id=? AND created_at>=CAST(?||'-01' AS date) AND created_at<(CAST(?||'-01' AS date)+INTERVAL '1 month') ORDER BY created_at`).all(req.user.id,month,month);
 const total=rows.reduce((sum,row)=>sum+Number(row.fee||0),0),paid=rows.filter(row=>row.payment_status==='successful').reduce((sum,row)=>sum+Number(row.fee||0),0);
 res.json({statement:{month,currency:'NGN',unit:'KOBO',deliveryCount:rows.length,total,paid,outstanding:total-paid,totalLabel:formatKobo(total)},deliveries:rows});
});
export default router;
