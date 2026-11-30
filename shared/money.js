export const KOBO_PER_NAIRA=100;

export function nairaToKobo(value,{allowZero=false}={}){
  const amount=Number(value);
  if(!Number.isFinite(amount))throw new TypeError('Amount must be a finite number.');
  const kobo=Math.round(amount*KOBO_PER_NAIRA);
  if(!Number.isSafeInteger(kobo)||(allowZero?kobo<0:kobo<=0))throw new RangeError('Amount is outside the supported range.');
  return kobo;
}

export function koboToNaira(value){
  const kobo=Number(value||0);
  if(!Number.isFinite(kobo))return 0;
  return kobo/KOBO_PER_NAIRA;
}

export function formatKobo(value,options={}){
  return new Intl.NumberFormat('en-NG',{
    style:'currency',currency:'NGN',minimumFractionDigits:0,maximumFractionDigits:2,...options,
  }).format(koboToNaira(value));
}
