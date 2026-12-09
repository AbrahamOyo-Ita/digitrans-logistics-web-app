import React,{useEffect,useMemo,useState} from 'react';
import {api,date,money,statusLabel} from '../lib/api';
import {useApiData} from '../lib/hooks';
import {downloadCsv} from '../lib/csv';
import {focusRecordElement} from '../lib/focus-record';
import {workspacePath} from '../../../shared/workspace-links.js';
import {Badge,Button,Card,Empty,Field,Input,Loading,Modal,PageTitle,Select,Textarea} from '../components/UI';
import {openPaymentReceipt} from '../lib/receipt';
import {koboToNaira} from '../../../shared/money.js';

const columns=[
 {key:'reference',label:'Payment reference'},
 {key:'amount',label:'Amount (NGN)'},
 {key:'provider',label:'Provider'},
 {key:'status',label:'Status'},
 {key:'created_at',label:'Created at'},
 {key:'updated_at',label:'Last updated'},
];

const REFUND_REASONS=['Delivery cancelled before pickup','Service not delivered','Duplicate payment','Overcharged / price correction','Customer request','Other'];

function PaymentDetail({id,user,navigate,onClose,onChanged}){
 const [data,setData]=useState(null),[error,setError]=useState(''),[note,setNote]=useState('');
 const [refunding,setRefunding]=useState(false),[busy,setBusy]=useState(false);
 const [form,setForm]=useState({amount:'',reason:REFUND_REASONS[0],details:'',customerNote:''});
 const load=()=>api(`/payments/${encodeURIComponent(id)}`).then(d=>{setData(d.payment);setForm(f=>({...f,amount:String(koboToNaira(d.payment.refundable||0))}));}).catch(e=>setError(e.message));
 useEffect(()=>{load();},[id]);
 const p=data,purpose=p?.purpose||{};
 const receipt=()=>{try{openPaymentReceipt(p);}catch(e){setNote(e.message);}};
 const openPurpose=()=>{const page={delivery:'deliveries',market_run:'market',waybill:'waybills'}[purpose.type];if(page){onClose();navigate(workspacePath(user.role,page,{focus:purpose.id}));}};
 const submitRefund=async e=>{
  e.preventDefault();setNote('');
  const amount=Number(form.amount);
  if(!(amount>0))return setNote('Enter a refund amount greater than zero.');
  if(Math.round(amount*100)>Number(p.refundable))return setNote(`You can refund at most ${money(p.refundable)}.`);
  const reason=form.reason==='Other'?form.details.trim():`${form.reason}${form.details.trim()?` — ${form.details.trim()}`:''}`;
  if(reason.length<3)return setNote('Add a short reason for the refund.');
  if(!window.confirm(`Refund ${money(Math.round(amount*100))} to ${p.payer?.full_name||'the customer'} through Paystack?\n\nThis sends real money back and cannot be undone.`))return;
  setBusy(true);
  try{
   const r=await api(`/payments/${p.id}/refund`,{method:'POST',body:{amount,reason,customerNote:form.customerNote.trim()||undefined,merchantNote:reason}});
   setNote(`Refund ${statusLabel(r.status)}. Paystack usually credits the customer within 3–10 working days.`);
   setRefunding(false);await load();onChanged?.();
  }catch(err){setNote(err.message);}
  finally{setBusy(false);}
 };
 const row=(label,value)=>value?<div className="flex justify-between gap-4 border-b border-slate-50 py-2 text-xs"><span className="text-slate-400">{label}</span><span className="text-right font-semibold text-ink break-all">{value}</span></div>:null;
 return <Modal title={p?`Payment ${p.reference}`:'Payment'} description={p?`${purpose.label||'Payment'} · ${date(p.created_at,{hour:'numeric',minute:'2-digit'})}`:''} onClose={onClose}>
  {error?<p className="text-sm text-rose-600">{error}</p>:!p?<Loading/>:<div className="space-y-4">
   <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-slate-50 p-4"><div><p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Amount</p><p className="mt-1 font-display text-2xl font-bold text-ink">{money(p.amount)}</p>{p.refunded>0&&<p className="mt-1 text-[11px] text-slate-500">{money(p.refunded)} refunded · net {money(Number(p.amount)-p.refunded)}</p>}</div><Badge status={p.status}/></div>
   <div>
    {row('For',purpose.reference?`${purpose.label} · ${purpose.reference}`:purpose.label)}
    {purpose.type==='delivery'&&row('Route',`${purpose.pickup_address} → ${purpose.dropoff_address}`)}
    {purpose.status&&row(`${purpose.label} status`,statusLabel(purpose.status))}
    {p.payer&&row('Paid by',[p.payer.full_name,p.payer.email,p.payer.phone].filter(Boolean).join(' · '))}
    {row('Provider',statusLabel(p.provider||''))}
    {p.provider_ref&&p.provider_ref!==p.reference&&row('Paystack reference',p.provider_ref)}
    {row('Last updated',date(p.updated_at,{hour:'numeric',minute:'2-digit'}))}
   </div>
   <div className="flex flex-wrap gap-2">
    {['successful','refunded'].includes(p.status)&&<Button size="sm" icon="download" onClick={receipt}>Receipt</Button>}
    {['delivery','market_run','waybill'].includes(purpose.type)&&purpose.id&&<Button size="sm" variant="outline" onClick={openPurpose}>Open {purpose.label.toLowerCase()}</Button>}
    {p.canRefund&&!refunding&&<Button size="sm" variant="outline" icon="refresh" onClick={()=>{setRefunding(true);setNote('');}}>Refund</Button>}
    <Button size="sm" variant="ghost" icon="support" onClick={()=>{onClose();navigate(workspacePath(user.role,'support',{relatedId:p.reference,category:'payments'}));}}>Get help</Button>
   </div>
   {p.refundInFlight>0&&<p className="rounded-xl bg-amber-50 p-3 text-[11px] text-amber-800">{money(p.refundInFlight)} is being refunded. Paystack confirms it automatically.</p>}
   {refunding&&<form onSubmit={submitRefund} className="space-y-3 rounded-2xl border border-slate-200 p-4">
    <p className="text-xs font-bold text-ink">Refund through Paystack</p>
    <div className="grid gap-3 sm:grid-cols-2">
     <Field label="Amount (₦)" hint={`Up to ${money(p.refundable)}`}><Input type="number" min="0.01" step="0.01" max={koboToNaira(p.refundable)} value={form.amount} onChange={e=>setForm({...form,amount:e.target.value})} required/></Field>
     <Field label="Reason"><Select value={form.reason} onChange={e=>setForm({...form,reason:e.target.value})}>{REFUND_REASONS.map(r=><option key={r}>{r}</option>)}</Select></Field>
    </div>
    <Field label={form.reason==='Other'?'Describe the reason':'Details (optional)'}><Textarea rows={2} maxLength={300} value={form.details} onChange={e=>setForm({...form,details:e.target.value})} required={form.reason==='Other'}/></Field>
    <Field label="Message to the customer (optional)"><Input maxLength={200} value={form.customerNote} onChange={e=>setForm({...form,customerNote:e.target.value})} placeholder="Shown on the customer's bank statement where supported"/></Field>
    <div className="flex justify-end gap-2"><Button type="button" variant="ghost" onClick={()=>setRefunding(false)}>Cancel</Button><Button type="submit" loading={busy}>Send refund</Button></div>
   </form>}
   {note&&<p role="status" className="rounded-xl bg-slate-50 p-3 text-[11px] text-slate-700">{note}</p>}
   {p.refunds?.length>0&&<div><p className="mb-1 text-[10px] font-bold uppercase tracking-widest text-slate-400">Refund history</p>{p.refunds.map(r=><div key={r.id} className="flex items-center justify-between gap-3 border-b border-slate-50 py-2 text-xs"><div><p className="font-semibold text-ink">{money(r.amount)}</p><p className="text-[10px] text-slate-400">{date(r.created_at,{hour:'numeric',minute:'2-digit'})}{r.reason?` · ${r.reason}`:''}</p></div><Badge status={r.status}/></div>)}</div>}
  </div>}
 </Modal>;
}

export default function PaymentsView({user,navigate,locationSearch=''}){
 const queryFocus=new URLSearchParams(locationSearch).get('focus')||'';
 const [focusId,setFocusId]=useState(queryFocus),[draft,setDraft]=useState({search:'',status:'',from:'',to:''}),[filters,setFilters]=useState({}),[page,setPage]=useState(1),[exporting,setExporting]=useState(false),[exportError,setExportError]=useState(''),[reconciling,setReconciling]=useState(false),[reconcileMessage,setReconcileMessage]=useState('');
 useEffect(()=>{
  setFocusId(queryFocus);
  if(queryFocus)setPage(1);
 },[queryFocus]);
 const params=new URLSearchParams({page:String(page),limit:'50'});
 for(const [key,value] of Object.entries(filters))if(value)params.set(key,value);
 if(focusId)params.set('focus',focusId);
 const path=useMemo(()=>`/payments?${params.toString()}`,[params.toString()]);
 const {data,loading,error,reload}=useApiData(path);
 const [openId,setOpenId]=useState('');
 const {data:paymentAvailability}=useApiData('/payments/availability');
 const rows=data?.payments||[],pages=Number(data?.pages||0),total=Number(data?.total||0);
 useEffect(()=>{
  if(!focusId||loading||!data)return;
  if(rows.some(row=>row.id===focusId))focusRecordElement(focusId);
 },[focusId,loading,data,rows]);
 const clearFocus=()=>{
  setFocusId('');
  navigate(workspacePath(user.role,'payments'),{replace:true});
 };
 const apply=event=>{
  event.preventDefault();
  if(draft.from&&draft.to&&draft.from>draft.to)return;
  setPage(1);
  if(focusId)clearFocus();
  setFilters(Object.fromEntries(Object.entries(draft).filter(([,value])=>value)));
 };
 const clear=()=>{
  setDraft({search:'',status:'',from:'',to:''});
  setFilters({});setPage(1);setExportError('');
  if(focusId)clearFocus();
 };
 const exportAll=async()=>{
  setExporting(true);setExportError('');
  try{
   const exportParams=new URLSearchParams({page:'1',limit:'100'});
   for(const [key,value] of Object.entries(filters))if(value)exportParams.set(key,value);
   if(focusId)exportParams.set('focus',focusId);
   let result=await api(`/payments?${exportParams.toString()}`),all=[...(result.payments||[])];
   const maxPages=Math.min(Number(result.pages||1),100);
   for(let next=2;next<=maxPages;next++){
    exportParams.set('page',String(next));
    const pageData=await api(`/payments?${exportParams.toString()}`);
    all.push(...(pageData.payments||[]));
   }
   if(Number(result.pages||1)>maxPages)throw new Error('This export is larger than 10,000 records. Narrow the date range before exporting.');
   downloadCsv('digitrans-payments.csv',all,columns);
  }catch(err){setExportError(err.message||'The CSV export could not be created.');}
  finally{setExporting(false);}
 };
 const invalidRange=draft.from&&draft.to&&draft.from>draft.to;
 const reconcile=async()=>{setReconciling(true);setReconcileMessage('');try{const result=await api('/payments/reconcile',{method:'POST',body:{olderThanMinutes:15}});setReconcileMessage(`Checked ${result.checked} records. ${result.errors} need manual review.`);reload();}catch(err){setReconcileMessage(err.message||'Reconciliation could not be completed.');}finally{setReconciling(false);}};
 return <><PageTitle eyebrow="Account activity" title="Payments" description={user.role==='finance_officer'||user.role==='super_admin'?'Filter and export payment records available to your finance permissions.':'Review your own payment references and download a copy of your filtered history.'} action={<div className="flex flex-wrap gap-2">{['finance_officer','super_admin'].includes(user.role)&&<Button variant="outline" loading={reconciling} disabled={reconciling} onClick={reconcile}>Check pending</Button>}<Button variant="outline" icon="download" loading={exporting} disabled={loading||!rows.length||exporting} onClick={exportAll}>Download CSV</Button></div>}/>
  {paymentAvailability?.available===false&&<Card className="mb-4 border-amber-200 bg-amber-50"><p role="status" className="text-sm text-amber-900">Online payments are temporarily unavailable. Your existing payment history is still available here.</p></Card>}
  {reconcileMessage&&<p role="status" className="mb-3 text-sm text-slate-700">{reconcileMessage}</p>}
  {focusId&&<Card className="mb-4 flex flex-wrap items-center justify-between gap-3 border-brand-200 bg-brand-50/70"><p className="text-xs font-semibold text-brand-900">Showing focused payment record <span className="font-mono">{focusId}</span>.</p><Button size="sm" variant="outline" onClick={clearFocus}>Show all payments</Button></Card>}
  <Card className="mb-4"><form onSubmit={apply} className="space-y-4"><div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"><Field label="Reference search"><Input value={draft.search} onChange={event=>setDraft({...draft,search:event.target.value})} placeholder="Payment reference"/></Field><Field label="Status"><Select value={draft.status} onChange={event=>setDraft({...draft,status:event.target.value})}><option value="">All statuses</option>{['pending','initiated','successful','under_review','failed','cancelled','reversed','refunded'].map(value=><option key={value} value={value}>{statusLabel(value)}</option>)}</Select></Field><Field label="From date"><Input type="date" value={draft.from} onChange={event=>setDraft({...draft,from:event.target.value})}/></Field><Field label="To date"><Input type="date" value={draft.to} onChange={event=>setDraft({...draft,to:event.target.value})}/></Field></div>{invalidRange&&<p className="text-xs text-rose-600">The start date must be on or before the end date.</p>}<div className="flex justify-end gap-2"><Button type="button" variant="ghost" onClick={clear}>Clear</Button><Button type="submit" disabled={!!invalidRange}>Apply filters</Button></div></form></Card>
  {exportError&&<Card className="mb-4 border-rose-200 bg-rose-50"><p className="text-xs text-rose-700">{exportError}</p></Card>}
  <div className="mb-3 flex flex-wrap items-center justify-between gap-2"><p className="text-xs text-slate-500">{loading?'Loading payments…':`${Number(data?.countOnPage??rows.length).toLocaleString()} shown · ${total.toLocaleString()} matching`}</p>{pages>1&&<p className="text-[10px] text-slate-400">Page {data?.page||page} of {pages}</p>}</div>
  {loading?<Loading/>:error?<Card><p className="text-sm text-rose-600">{error}</p></Card>:!rows.length?<Empty icon="wallet" title="No payments found" description="Try a wider date range or another status."/>:<Card padding="p-0"><div className="overflow-x-auto"><table className="w-full min-w-[780px] text-left"><thead><tr className="border-b border-slate-100 text-[9px] font-bold uppercase tracking-widest text-slate-400"><th className="px-4 py-3">Reference</th><th className="px-4 py-3">Amount</th><th className="px-4 py-3">Provider</th><th className="px-4 py-3">Status</th><th className="px-4 py-3">Created</th><th className="px-4 py-3">Updated</th><th className="px-4 py-3 text-right">Details</th></tr></thead><tbody>{rows.map(payment=><tr key={payment.id} data-record-id={payment.id} tabIndex={0} role="button" aria-label={`Open payment ${payment.reference}`} onClick={()=>setOpenId(payment.id)} onKeyDown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();setOpenId(payment.id);}}} className="cursor-pointer border-b border-slate-50 text-xs transition hover:bg-slate-50 focus:bg-slate-50 focus:outline-none"><td className="px-4 py-3 font-bold text-ink">{payment.reference}</td><td className="px-4 py-3 font-semibold">{money(payment.amount)}</td><td className="px-4 py-3 text-slate-500">{statusLabel(payment.provider||'')}</td><td className="px-4 py-3"><Badge status={payment.status}/></td><td className="px-4 py-3 text-slate-500">{date(payment.created_at,{hour:'numeric',minute:'2-digit'})}</td><td className="px-4 py-3 text-slate-500">{date(payment.updated_at,{hour:'numeric',minute:'2-digit'})}</td><td className="px-4 py-3 text-right"><Button size="sm" variant="ghost" onClick={e=>{e.stopPropagation();setOpenId(payment.id);}}>View</Button></td></tr>)}</tbody></table></div></Card>}
  {!loading&&!error&&pages>1&&<div className="mt-4 flex items-center justify-between gap-3"><Button size="sm" variant="outline" disabled={page<=1} onClick={()=>setPage(value=>Math.max(1,value-1))}>Previous</Button><span className="text-[10px] text-slate-400">Page {page} of {pages}</span><Button size="sm" variant="outline" disabled={page>=pages} onClick={()=>setPage(value=>Math.min(pages,value+1))}>Next</Button></div>}
 {openId&&<PaymentDetail id={openId} user={user} navigate={navigate} onClose={()=>setOpenId('')} onChanged={reload}/>}</>;
}
