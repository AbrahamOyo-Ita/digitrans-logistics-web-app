// Notification alert tones synthesised with the Web Audio API (no audio files to
// load). Browsers only allow sound after the person has interacted with the page,
// so the audio context is unlocked on the first click, tap or key press.

const PREF_KEY='digitrans:notification-sound';
let context=null;

function audioContext(){
 if(typeof window==='undefined')return null;
 const Ctor=window.AudioContext||window.webkitAudioContext;
 if(!Ctor)return null;
 if(!context)context=new Ctor();
 return context;
}

export function soundEnabled(){
 try{return window.localStorage.getItem(PREF_KEY)!=='off';}catch{return true;}
}
export function setSoundEnabled(on){
 try{window.localStorage.setItem(PREF_KEY,on?'on':'off');}catch{}
}

export function unlockNotificationSound(){
 const ctx=audioContext();
 if(ctx&&ctx.state==='suspended')ctx.resume().catch(()=>{});
}

function tone(ctx,{frequency,start,duration,volume}){
 const osc=ctx.createOscillator(),gain=ctx.createGain();
 osc.type='sine';
 osc.frequency.setValueAtTime(frequency,start);
 gain.gain.setValueAtTime(0.0001,start);
 gain.gain.exponentialRampToValueAtTime(volume,start+0.015);
 gain.gain.exponentialRampToValueAtTime(0.0001,start+duration);
 osc.connect(gain).connect(ctx.destination);
 osc.start(start);
 osc.stop(start+duration+0.05);
}

// 'alert' (operations staff): loud, three rising notes, repeated once so it is
// hard to miss on a busy shift. 'chime' (customers, riders, partners): a clear
// two-note chime.
export function playNotificationSound(kind='chime'){
 if(!soundEnabled())return;
 const ctx=audioContext();
 if(!ctx)return;
 if(ctx.state==='suspended')ctx.resume().catch(()=>{});
 const now=ctx.currentTime+0.02;
 if(kind==='alert'){
  const notes=[784,988,1319];
  for(const round of [0,0.62])notes.forEach((frequency,i)=>tone(ctx,{frequency,start:now+round+i*0.14,duration:0.32,volume:0.9}));
 }else{
  tone(ctx,{frequency:880,start:now,duration:0.35,volume:0.6});
  tone(ctx,{frequency:1320,start:now+0.16,duration:0.5,volume:0.6});
 }
}
