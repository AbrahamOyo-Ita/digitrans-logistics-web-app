import React,{useRef,useState} from 'react';
import {api,mediaUrl,upload} from '../lib/api';
import {Button,Card} from './UI';

const MAX_BYTES=5*1024*1024;
const TYPES=['image/jpeg','image/png','image/webp'];

export default function ProfilePhotoCard({user,onUserChange,showToast}){
 const input=useRef(null);
 const [busy,setBusy]=useState(''),[error,setError]=useState(''),[preview,setPreview]=useState('');
 const current=preview||(user.profile_photo_url?mediaUrl(user.profile_photo_url):'');
 const initials=(user.full_name||user.email||'D').split(' ').map(x=>x[0]).join('').slice(0,2).toUpperCase();
 const choose=async e=>{
  const file=e.target.files?.[0];e.target.value='';
  if(!file)return;
  if(!TYPES.includes(file.type))return setError('Choose a JPG, PNG or WebP image.');
  if(file.size>MAX_BYTES)return setError('Choose an image smaller than 5 MB.');
  setError('');setBusy('upload');
  const local=URL.createObjectURL(file);setPreview(local);
  try{
   const out=await upload('/auth/profile/photo',file);
   onUserChange?.(out.user);
   showToast?.({title:'Profile photo updated',message:'Your new photo is now on your account.'});
  }catch(err){setError(err.message);}
  finally{setPreview('');URL.revokeObjectURL(local);setBusy('');}
 };
 const remove=async()=>{
  setBusy('remove');setError('');
  try{const out=await api('/auth/profile/photo',{method:'DELETE'});onUserChange?.(out.user);showToast?.({title:'Profile photo removed',message:'Your initials will be shown instead.'});}
  catch(err){setError(err.message);}finally{setBusy('');}
 };
 return <Card className="mb-6 max-w-4xl"><div className="flex flex-col gap-4 sm:flex-row sm:items-center">
  {current?<img src={current} alt="Your profile" className="h-20 w-20 shrink-0 rounded-2xl object-cover ring-1 ring-slate-200"/>:<span className="grid h-20 w-20 shrink-0 place-items-center rounded-2xl bg-gold-100 text-xl font-extrabold text-brand-900">{initials}</span>}
  <div className="min-w-0 flex-1"><h2 className="text-sm font-bold text-ink">Profile photo</h2><p className="mt-1 text-xs text-slate-500">JPG, PNG or WebP, up to 5 MB. Stored privately and shown only inside your DigiTrans account.</p>{error&&<p className="mt-2 text-xs font-semibold text-rose-600">{error}</p>}</div>
  <div className="flex gap-2"><input ref={input} type="file" accept={TYPES.join(',')} className="hidden" onChange={choose}/><Button size="sm" icon="user" loading={busy==='upload'} disabled={Boolean(busy)} onClick={()=>input.current?.click()}>{user.profile_photo_url?'Change photo':'Upload photo'}</Button>{user.profile_photo_url&&<Button size="sm" variant="outline" loading={busy==='remove'} disabled={Boolean(busy)} onClick={remove}>Remove</Button>}</div>
 </div></Card>;
}
