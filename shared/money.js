export const KOBO_PER_NAIRA=100;

export function nairaToKobo(value,{allowZero=false}={}){
  if(typeof value==='number'&&!Number.isFinite(value))throw new TypeError('Amount must be a finite number.');
  const input=String(value).trim();
  if(input.startsWith('-'))throw new RangeError('Amount is outside the supported range.');
  if(!/^\d+(?:\.\d{1,2})?$/.test(input))throw new TypeError('Amount must have no more than two decimal places.');
  const [whole,fraction='']=input.split('.');
  const kobo=BigInt(whole)*100n+BigInt(fraction.padEnd(2,'0'));
  if(kobo>BigInt(Number.MAX_SAFE_INTEGER)||(allowZero?kobo<0n:kobo<=0n))throw new RangeError('Amount is outside the supported range.');
  return Number(kobo);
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
