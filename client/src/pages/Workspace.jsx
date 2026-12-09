import React,{useCallback,useEffect,useMemo,useRef,useState} from 'react';
import Icon from '../components/Icon';
import Brand from '../components/Brand';
import {api,lastWriteAt,mediaUrl} from '../lib/api';
import {announceDataChanged} from '../lib/hooks';
import {playNotificationSound,setSoundEnabled,soundEnabled,unlockNotificationSound} from '../lib/notification-sound';
import WorkspaceContent from './WorkspaceContent';
import {Empty} from '../components/UI';
import {ADMIN_ROLE_IDS,ADMIN_ROLE_LABELS,ROLE_PREFIX} from '../../../shared/roles.js';
import {notificationHref} from '../../../shared/notification-links.js';
import {workspacePath} from '../../../shared/workspace-links.js';

const names={customer:'Customer',student:'Student',rider:'Rider',vendor:'Business',investor:'Investor',...ADMIN_ROLE_LABELS};
const icons={overview:'home',attention:'alert',dashboard:'home',booking:'plus',bulk:'file',deliveries:'truck',history:'file',market:'bag',waybills:'box',profile:'user',notifications:'bell',support:'support',jobs:'bike',earnings:'wallet',documents:'shield',business:'chart',opportunities:'chart',applications:'file',withdrawals:'wallet',riders:'bike',vendors:'users',customers:'users',students:'shield',finance:'wallet',payments:'wallet',investments:'chart',pricing:'settings',website:'globe',audit:'file',team:'users',contact:'mail'};
const adminNavigation=[
 {key:'overview',label:'Operations overview',any:['deliveries.read','investments.read','finance.read','users.read']},
 {key:'attention',label:'Needs attention',any:['deliveries.read','riders.review','vendors.review','students.review','market_runs.manage','waybills.manage','finance.read','investments.read','support.manage']},
 {key:'deliveries',label:'Delivery operations',any:['deliveries.read']},
 {key:'booking',label:'Manual booking',any:['deliveries.create']},
 {key:'riders',label:'Rider applications',any:['riders.review']},
 {key:'vendors',label:'Vendor applications',any:['vendors.review']},
 {key:'customers',label:'Accounts & verification',any:['users.read']},
 {key:'students',label:'Student verification',any:['students.review']},
 {key:'waybills',label:'Waybills',any:['waybills.manage']},
 {key:'market',label:'Market Runs',any:['market_runs.manage']},
 {key:'finance',label:'Finance & settlements',any:['finance.read']},
 {key:'payments',label:'Payments',any:['finance.read']},
 {key:'investments',label:'Investments',any:['investments.read']},
 {key:'withdrawals',label:'Rider payout requests',any:['finance.read']},
 {key:'pricing',label:'Pricing & service areas',any:['pricing.read','pricing.manage']},
 {key:'website',label:'Public website',any:['content.manage']},
 {key:'support',label:'Support requests',any:['support.manage']},
 {key:'contact',label:'Public enquiries',any:['support.manage']},
 {key:'notifications',label:'Notifications',any:['deliveries.read','finance.read','users.read','investments.read','support.manage']},
 {key:'audit',label:'Audit history',any:['audit.read']},
 {key:'team',label:'Admin users',any:['admin.manage'],superAdminOnly:true},
];
function navFor(role,permissions=[],vendorStaff=null){
 if(ADMIN_ROLE_IDS.includes(role)){
  const grants=new Set(permissions);
  return adminNavigation.filter(item=>(role==='super_admin'||!item.superAdminOnly)&&item.any.some(permission=>role==='super_admin'||grants.has(permission))
   ).map(item=>item.key==='overview'&&role==='investment_manager'?{...item,label:'Investment overview'}:item);
 }
 if(['customer','student'].includes(role))return [{key:'overview',label:'Overview'},{key:'booking',label:'Book a delivery'},{key:'market',label:'Market Runs'},{key:'waybills',label:'Intercity waybills'},{key:'history',label:'Delivery history'},{key:'payments',label:'Payments'},...(role==='student'?[{key:'documents',label:'Student ID'}]:[]),{key:'notifications',label:'Notifications'},{key:'profile',label:'My profile'},{key:'support',label:'Help & support'}];
 if(role==='rider')return [{key:'overview',label:'Rider dashboard'},{key:'jobs',label:'My assignments'},{key:'earnings',label:'Earnings & settlements'},{key:'documents',label:'Verification documents'},{key:'profile',label:'Rider profile'},{key:'notifications',label:'Notifications'},{key:'support',label:'Help & support'}];
 if(role==='vendor'){
  const staffRole=vendorStaff?.role||null,hidden=new Set(staffRole==='viewer'?['booking','bulk','documents','team']:staffRole==='dispatcher'?['documents','team']:staffRole?['team']:[]);
  return [{key:'overview',label:'Business overview'},{key:'booking',label:'New delivery request'},{key:'bulk',label:'Bulk deliveries & billing'},{key:'deliveries',label:'Active deliveries'},{key:'history',label:'Delivery history'},{key:'payments',label:'Payments'},{key:'documents',label:'Business documents'},{key:'team',label:'Team & staff logins'},{key:'profile',label:staffRole?'My profile':'Business profile'},{key:'notifications',label:'Notifications'},{key:'support',label:'Help & support'}].filter(item=>!hidden.has(item.key));
 }
 if(role==='investor')return [{key:'overview',label:'Investor dashboard'},{key:'opportunities',label:'Opportunities'},{key:'applications',label:'My applications'},{key:'withdrawals',label:'Withdrawals'},{key:'payments',label:'Payments'},{key:'documents',label:'Verification documents'},{key:'profile',label:'Investor profile'},{key:'notifications',label:'Notifications'},{key:'support',label:'Help & support'}];
 return [];
}
const pathFor=(role,key,query={})=>workspacePath(role,key,query);

export default function Workspace({user,navigate,onLogout,showToast,locationSearch=window.location.search,onUserChange}){
 const [mobileOpen,setMobileOpen]=useState(false),[notifications,setNotifications]=useState([]),[notificationsOpen,setNotificationsOpen]=useState(false),[unread,setUnread]=useState(0);
 const role=user.role,items=useMemo(()=>navFor(role,user.permissions||[],user.vendor_staff),[role,user.permissions,user.vendor_staff]);
 const prefix=ROLE_PREFIX[role]||'/ops',pathname=window.location.pathname;
 let key=pathname.replace(prefix,'').split('/').filter(Boolean)[0]||'overview';
 if(role==='student'&&pathname.startsWith('/customer'))key=pathname.replace('/customer','').split('/').filter(Boolean)[0]||'overview';
 const pageAllowed=items.some(item=>item.key===key),active=items.find(item=>item.key===key)||items[0];
 const displayName=user.role_label||names[role]||role;
 useEffect(()=>{if(!pageAllowed&&items[0])navigate(pathFor(role,items[0].key),{replace:true});},[pageAllowed,items,role,navigate]);
 const isStaff=ADMIN_ROLE_IDS.includes(role);
 const [soundOn,setSoundOn]=useState(()=>soundEnabled());
 const seen=useRef(null);
 // Live notifications: check every few seconds while the tab is visible and the
 // moment it becomes visible again. New items play a sound, show a toast and
 // refresh every open list, so updates made by another account appear without
 // reloading the page.
 const loadNotices=useCallback(async()=>{
  try{
   const d=await api('/notifications?limit=50',{background:true});const list=d.notifications||[];
   if(seen.current){
    const fresh=list.filter(n=>!n.is_read&&!seen.current.has(n.id));
    if(fresh.length){
     const ownAction=Date.now()-lastWriteAt()<6000;
     if(!ownAction){
      playNotificationSound(isStaff?'alert':'chime');
      showToast?.({title:fresh[0].title,message:fresh.length>1?`${fresh[0].message} · and ${fresh.length-1} more`:fresh[0].message});
     }
     announceDataChanged();
    }
   }
   seen.current=new Set([...(seen.current||[]),...list.map(n=>n.id)]);
   setNotifications(list);setUnread(d.unread||0);
  }catch{}
 },[isStaff,showToast]);
 useEffect(()=>{
  let timer=null,stopped=false;
  const tick=async()=>{if(stopped)return;if(document.visibilityState==='visible')await loadNotices();if(!stopped)timer=window.setTimeout(tick,5000);};
  const wake=()=>{if(document.visibilityState==='visible'){window.clearTimeout(timer);tick();}};
  tick();
  document.addEventListener('visibilitychange',wake);window.addEventListener('focus',wake);
  const unlock=()=>unlockNotificationSound();
  window.addEventListener('pointerdown',unlock);window.addEventListener('keydown',unlock);
  return()=>{stopped=true;window.clearTimeout(timer);document.removeEventListener('visibilitychange',wake);window.removeEventListener('focus',wake);window.removeEventListener('pointerdown',unlock);window.removeEventListener('keydown',unlock);};
 },[loadNotices]);
 useEffect(()=>{
  const base=document.title.replace(/^\(\d+\+?\)\s*/,'');
  document.title=unread?`(${unread>99?'99+':unread}) ${base}`:base;
 },[unread]);
 const toggleSound=()=>{const next=!soundOn;setSoundEnabled(next);setSoundOn(next);if(next){unlockNotificationSound();playNotificationSound(isStaff?'alert':'chime');}};
 const openNotifications=async()=>{setNotificationsOpen(true);loadNotices();};
 const openNotification=async n=>{
  try{if(!n.is_read)await api(`/notifications/${n.id}/read`,{method:'PATCH'});}catch{}
  setNotificationsOpen(false);
  navigate(notificationHref(n,user));
  loadNotices();
 };
 const clickNav=item=>{navigate(pathFor(role,item.key));setMobileOpen(false);};
 const initials=(user.full_name||user.email||'D').split(' ').map(x=>x[0]).join('').slice(0,2).toUpperCase();
 const Sidebar=({mobile=false})=><div className="flex h-full flex-col"><div className="flex h-[72px] items-center justify-between border-b border-slate-100 px-5"><Brand onClick={()=>navigate('/')}/>{mobile&&<button onClick={()=>setMobileOpen(false)} className="grid h-9 w-9 place-items-center rounded-xl text-slate-400 hover:bg-slate-100"><Icon name="close"/></button>}</div><div className="px-4 pt-5"><div className="rounded-xl bg-brand-50 px-3 py-2.5"><p className="text-[9px] font-bold uppercase tracking-[.17em] text-brand-700">Your workspace</p><p className="mt-1 text-xs font-bold text-ink">{displayName}</p></div></div><nav className="custom-scroll flex-1 space-y-1 overflow-y-auto px-3 py-4">{items.map(item=><button key={item.key} onClick={()=>clickNav(item)} className={`group flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-[12px] font-semibold transition ${key===item.key?'bg-brand-800 text-white shadow-sm':'text-slate-500 hover:bg-slate-100 hover:text-ink'}`}><Icon name={icons[item.key]||'file'} size={17} className={key===item.key?'text-gold-300':'text-slate-400 group-hover:text-brand-700'}/><span className="flex-1">{item.label}</span>{item.key==='notifications'&&unread>0&&<span className={`grid h-5 min-w-5 place-items-center rounded-full px-1 text-[9px] font-bold ${key===item.key?'bg-gold-400 text-brand-950':'bg-brand-100 text-brand-700'}`}>{unread>9?'9+':unread}</span>}</button>)}</nav><div className="border-t border-slate-100 px-4 py-4"><div className="flex items-center gap-3">{user.profile_photo_url?<img src={mediaUrl(user.profile_photo_url)} alt="" className="h-9 w-9 shrink-0 rounded-xl object-cover"/>:<span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-gold-100 text-xs font-extrabold text-brand-900">{initials}</span>}<span className="min-w-0 flex-1"><span className="block truncate text-xs font-bold text-ink">{user.full_name||'DigiTrans user'}</span><span className="mt-0.5 block text-[10px] capitalize text-slate-400">{displayName}</span></span><button onClick={onLogout} title="Sign out" className="grid h-8 w-8 place-items-center rounded-lg text-slate-400 transition hover:bg-rose-50 hover:text-rose-600"><Icon name="logout" size={16}/></button></div></div></div>;
 return <div className="min-h-screen bg-[#f6f8f6]"><aside className="fixed inset-y-0 left-0 z-40 hidden w-[248px] border-r border-slate-200/80 bg-white lg:block"><Sidebar/></aside>{mobileOpen&&<div className="fixed inset-0 z-[80] bg-ink/40 lg:hidden" onMouseDown={e=>e.target===e.currentTarget&&setMobileOpen(false)}><aside className="h-full w-[290px] bg-white shadow-lift"><Sidebar mobile/></aside></div>}<div className="min-h-screen lg:pl-[248px]"><header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur-xl"><div className="mx-auto flex h-[72px] max-w-[1600px] items-center justify-between gap-3 px-4 sm:px-7"><div className="flex min-w-0 items-center gap-3"><button className="grid h-10 w-10 place-items-center rounded-xl text-slate-500 hover:bg-slate-100 lg:hidden" onClick={()=>setMobileOpen(true)} aria-label="Open menu"><Icon name="menu"/></button><div><p className="text-[9px] font-bold uppercase tracking-[.16em] text-slate-400">{displayName} workspace</p><p className="mt-0.5 truncate text-sm font-bold text-ink">{active?.label||'Overview'}</p></div></div><div className="flex items-center gap-2 sm:gap-3"><button className="hidden items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-[10px] font-semibold text-slate-500 transition hover:bg-white sm:flex" onClick={()=>navigate('/')}><Icon name="globe" size={14}/>Public website<Icon name="external" size={12}/></button><button onClick={openNotifications} className="relative grid h-10 w-10 place-items-center rounded-xl border border-slate-200 text-slate-500 transition hover:bg-slate-50" aria-label="Notifications"><Icon name="bell" size={18}/>{unread>0&&<span className="absolute right-2 top-2 h-2 w-2 rounded-full border-2 border-white bg-gold-500"/>}</button><span className="hidden h-8 w-px bg-slate-200 sm:block"/><div className="hidden text-right sm:block"><p className="max-w-[150px] truncate text-[11px] font-bold text-ink">{user.full_name||user.email}</p><p className="text-[9px] text-slate-400">{user.email}</p></div>{user.profile_photo_url?<img src={mediaUrl(user.profile_photo_url)} alt="" className="h-9 w-9 rounded-xl object-cover sm:hidden"/>:<span className="grid h-9 w-9 place-items-center rounded-xl bg-brand-800 text-[10px] font-bold text-white sm:hidden">{initials}</span>}</div></div></header><main className="mx-auto max-w-[1500px] px-4 py-7 sm:px-7 sm:py-9"><WorkspaceContent key={`${role}:${pageAllowed?key:'access-denied'}`} user={user} onUserChange={onUserChange} page={pageAllowed?key:items.length?'access-denied':'no-access'} navigate={navigate} showToast={showToast} locationSearch={locationSearch}/></main><footer className="border-t border-slate-200/70 px-5 py-4 text-center text-[10px] text-slate-400 lg:ml-0">DigiTrans Logistics <span className="mx-1">·</span> Calabar, Cross River State <span className="mx-1">·</span> Keep every journey moving.</footer></div>{notificationsOpen&&<div className="fixed inset-0 z-[90] flex justify-end bg-ink/35" onMouseDown={e=>e.target===e.currentTarget&&setNotificationsOpen(false)}><div className="flex h-full w-full max-w-md flex-col bg-white shadow-lift"><div className="flex items-center justify-between border-b border-slate-100 px-5 py-4"><div><h2 className="font-bold text-ink">Notifications</h2><p className="mt-1 text-[10px] text-slate-400">Just for your account. Updates arrive live.</p></div><button type="button" onClick={toggleSound} aria-pressed={soundOn} className={`ml-auto mr-2 rounded-lg border px-2.5 py-1.5 text-[10px] font-bold ${soundOn?'border-brand-200 bg-brand-50 text-brand-800':'border-slate-200 text-slate-500'}`}>{soundOn?'Sound on':'Sound off'}</button><button onClick={()=>setNotificationsOpen(false)} className="grid h-9 w-9 place-items-center rounded-xl text-slate-400 hover:bg-slate-100"><Icon name="close"/></button></div><div className="custom-scroll flex-1 overflow-auto p-4">{notifications.length?notifications.map(n=><button key={n.id} onClick={()=>openNotification(n)} className={`mb-2 block w-full rounded-xl border p-3.5 text-left transition ${n.is_read?'border-slate-100 bg-white':'border-brand-100 bg-brand-50/70'}`}><div className="flex items-start justify-between gap-3"><p className="text-xs font-bold text-ink">{n.title}</p>{!n.is_read&&<span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-brand-600"/>}</div><p className="mt-1 text-xs leading-5 text-slate-500">{n.message}</p><p className="mt-2 text-[9px] text-slate-400">{new Date(n.created_at).toLocaleString('en-NG')}</p></button>):<Empty compact icon="bell" title="Nothing new" description="Important activity will show up here."/>}</div></div></div>}</div>;
}
