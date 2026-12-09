import {useCallback,useEffect,useRef,useState} from 'react';
import {api} from './api';

// Fired whenever something elsewhere in the workspace may have changed the
// server state (a new notification arrived, an action completed). Every mounted
// useApiData view refreshes itself in the background in response.
export const DATA_CHANGED_EVENT='digitrans:data-changed';
export function announceDataChanged(){
 if(typeof window!=='undefined')window.dispatchEvent(new Event(DATA_CHANGED_EVENT));
}

export function useApiData(path,enabled=true){
 const [data,setData]=useState(null),[loading,setLoading]=useState(Boolean(enabled)),[error,setError]=useState(''),[tick,setTick]=useState(0);
 const loadedPath=useRef(null);
 const reload=useCallback(()=>setTick(v=>v+1),[]);
 useEffect(()=>{
  if(!enabled||!path){setLoading(false);return;}
  let live=true;
  // Show the full loading state only the first time a path loads. Later
  // refreshes keep the current rows on screen and swap in the new data, so an
  // action never blanks the page while the list reloads.
  const firstLoad=loadedPath.current!==path;
  if(firstLoad){setLoading(true);setError('');}
  api(path,firstLoad?{}:{background:true}).then(d=>{if(live){setData(d);setError('');loadedPath.current=path;}}).catch(e=>{if(live&&firstLoad)setError(e.message);}).finally(()=>{if(live)setLoading(false);});
  return()=>{live=false;};
 },[path,enabled,tick]);
 useEffect(()=>{
  if(!enabled||!path)return undefined;
  window.addEventListener(DATA_CHANGED_EVENT,reload);
  return()=>window.removeEventListener(DATA_CHANGED_EVENT,reload);
 },[path,enabled,reload]);
 return {data,loading,error,reload,setData};
}
