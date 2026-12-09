import {money,statusLabel} from './api';

const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

/** PRD 5.4: a printable / save-as-PDF electronic receipt for a paid delivery. */
export function openDeliveryReceipt(delivery){
  const win=window.open('','_blank','width=520,height=720');
  if(!win)throw new Error('Allow pop-ups for this site to download receipts.');
  const b=delivery.fee_breakdown||{};
  const line=(label,value)=>value===undefined||value===null||value===''?'':`<tr><td>${escapeHtml(label)}</td><td class="r">${escapeHtml(typeof value==='number'?money(value):value)}</td></tr>`;
  const paidVia=delivery.payment_method==='cash'?'Cash on delivery':'Online (Paystack)';
  win.document.open();
  win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Receipt ${escapeHtml(delivery.reference)}</title>
<style>body{font:13px/1.45 system-ui,sans-serif;color:#0f172a;margin:0;padding:24px;background:#f8fafc}.r{text-align:right}
.card{max-width:460px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:24px}
h1{font-size:18px;margin:0}.muted{color:#64748b;font-size:11px}table{width:100%;border-collapse:collapse;margin-top:14px}
td{padding:6px 0;border-top:1px solid #f1f5f9}.total td{font-weight:700;font-size:15px;border-top:2px solid #0f172a}
.tag{display:inline-block;margin-top:10px;padding:3px 10px;border-radius:999px;background:#ecfdf5;color:#047857;font-weight:700;font-size:11px}
@media print{body{background:#fff;padding:0}.card{border:0}}</style></head><body><div class="card">
<h1>DigiTrans Logistics</h1><p class="muted">Electronic delivery receipt · Calabar, Cross River State</p>
<table>${line('Receipt for',delivery.reference)}${line('Date',new Date(delivery.created_at).toLocaleString('en-NG'))}${line('Pickup',delivery.pickup_address)}${line('Drop-off',delivery.dropoff_address)}${line('Recipient',delivery.recipient_name)}${line('Status',statusLabel(delivery.status))}${delivery.rider?line('Rider',delivery.rider.full_name):''}</table>
<table>${line('Base fare',b.base_fee)}${b.distance_km!==undefined?line('Distance',`${b.distance_km} km`):''}${line('Distance charge',b.distance_charge)}${line('Surcharges',b.surcharges)}${b.discount?line('Discount',-Number(b.discount)):''}<tr class="total"><td>Total paid</td><td class="r">${escapeHtml(money(delivery.fee))}</td></tr></table>
<span class="tag">Paid · ${escapeHtml(paidVia)}</span>
<p class="muted" style="margin-top:16px">Pricing version ${escapeHtml(b.pricing_version||'-')}. Amounts are in Nigerian Naira. Keep this receipt for your records.</p></div></body></html>`);
  win.document.close();
  win.focus();
  window.setTimeout(()=>win.print(),300);
}

/** A printable / save-as-PDF receipt for any online payment, with refunds shown. */
export function openPaymentReceipt(payment){
  const win=window.open('','_blank','width=520,height=720');
  if(!win)throw new Error('Allow pop-ups for this site to download receipts.');
  const line=(label,value)=>value===undefined||value===null||value===''?'':`<tr><td>${escapeHtml(label)}</td><td class="r">${escapeHtml(value)}</td></tr>`;
  const p=payment.purpose||{};
  const refunded=Number(payment.refunded||0),net=Number(payment.amount)-refunded;
  const tag=payment.status==='refunded'?'Refunded':refunded>0?'Partly refunded':statusLabel(payment.status);
  win.document.open();
  win.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Receipt ${escapeHtml(payment.reference)}</title>
<style>body{font:13px/1.45 system-ui,sans-serif;color:#0f172a;margin:0;padding:24px;background:#f8fafc}.r{text-align:right}
.card{max-width:460px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:24px}
h1{font-size:18px;margin:0}.muted{color:#64748b;font-size:11px}table{width:100%;border-collapse:collapse;margin-top:14px}
td{padding:6px 0;border-top:1px solid #f1f5f9}.total td{font-weight:700;font-size:15px;border-top:2px solid #0f172a}
.tag{display:inline-block;margin-top:10px;padding:3px 10px;border-radius:999px;background:#ecfdf5;color:#047857;font-weight:700;font-size:11px}
@media print{body{background:#fff;padding:0}.card{border:0}}</style></head><body><div class="card">
<h1>DigiTrans Logistics</h1><p class="muted">Payment receipt · Calabar, Cross River State</p>
<table>${line('Payment reference',payment.reference)}${line('Paystack reference',payment.provider_ref&&payment.provider_ref!==payment.reference?payment.provider_ref:'')}${line('Date',new Date(payment.created_at).toLocaleString('en-NG'))}${line('Paid by',payment.payer?.full_name||payment.payer?.email)}${line('For',`${p.label||'Payment'}${p.reference?` · ${p.reference}`:''}`)}${line('Method','Online (Paystack)')}</table>
<table><tr><td>Amount paid</td><td class="r">${escapeHtml(money(payment.amount))}</td></tr>${refunded?`<tr><td>Refunded</td><td class="r">−${escapeHtml(money(refunded))}</td></tr>`:''}<tr class="total"><td>${refunded?'Net paid':'Total paid'}</td><td class="r">${escapeHtml(money(net))}</td></tr></table>
<span class="tag">${escapeHtml(tag)}</span>
<p class="muted" style="margin-top:16px">Amounts are in Nigerian Naira. Keep this receipt for your records.</p></div></body></html>`);
  win.document.close();
  win.focus();
  window.setTimeout(()=>win.print(),300);
}
