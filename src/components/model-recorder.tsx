'use client';
import {useEffect,useRef,useState} from 'react';
export function ModelRecorder({getCanvas,onActive,name}:{getCanvas:()=>HTMLCanvasElement|null;onActive:(active:boolean)=>void;name:string}){
 const [supported,setSupported]=useState(false),[active,setActive]=useState(false),[seconds,setSeconds]=useState(0),[error,setError]=useState(''),[clip,setClip]=useState<{url:string;extension:string}|null>(null);
 const recorder=useRef<MediaRecorder|null>(null),stream=useRef<MediaStream|null>(null),mounted=useRef(true),callback=useRef(onActive);callback.current=onActive;
 useEffect(()=>{mounted.current=true;setSupported(typeof MediaRecorder!=='undefined'&&typeof HTMLCanvasElement.prototype.captureStream==='function');return()=>{mounted.current=false;recorder.current?.state==='recording'&&recorder.current.stop();stream.current?.getTracks().forEach(t=>t.stop());};},[]);
 useEffect(()=>()=>{if(clip)URL.revokeObjectURL(clip.url);},[clip]);
 useEffect(()=>{if(!active)return;const started=Date.now();const timer=setInterval(()=>{setSeconds(Math.floor((Date.now()-started)/1000));if(Date.now()-started>=60000)stop();},250);return()=>clearInterval(timer);},[active]);
 function stop(){if(recorder.current&&recorder.current.state!=='inactive')recorder.current.stop();}
 function start(){
  setError('');setClip(null);const canvas=getCanvas();if(!canvas)return;
  try{
   const mime=['video/webm;codecs=vp9','video/webm;codecs=vp8','video/webm','video/mp4'].find(type=>MediaRecorder.isTypeSupported(type));if(!mime)throw Error('No supported video encoder is available in this browser.');
   const capture=canvas.captureStream(30);stream.current=capture;const rec=new MediaRecorder(capture,{mimeType:mime,videoBitsPerSecond:5_000_000});recorder.current=rec;
   const chunks:Blob[]=[];let bytes=0;
   rec.ondataavailable=e=>{if(e.data.size){chunks.push(e.data);bytes+=e.data.size;if(bytes>=50*1024*1024)stop();}};
   rec.onerror=()=>{if(mounted.current)setError('Recording failed in this browser. Try Chrome or a smaller viewport.');stop();};
   rec.onstop=()=>{capture.getTracks().forEach(t=>t.stop());if(!mounted.current)return;setActive(false);callback.current(false);const blob=new Blob(chunks,{type:rec.mimeType});if(blob.size)setClip({url:URL.createObjectURL(blob),extension:rec.mimeType.includes('mp4')?'mp4':'webm'});else setError('The browser produced an empty recording.');};
   rec.start(1000);setSeconds(0);setActive(true);callback.current(true);
  }catch(e){stream.current?.getTracks().forEach(t=>t.stop());setError((e as Error).message);setActive(false);callback.current(false);}
 }
 return <div className="model-recorder"><button className={`button small ${active?'primary':'secondary'}`} disabled={!supported} onClick={active?stop:start} aria-pressed={active}>{active?'Stop recording':'Record animation'}</button>{active&&<span role="status" className="recording-status">● Recording {seconds}s / 60s</span>}{clip&&<a className="text-button" href={clip.url} download={`${name.replace(/[^a-zA-Z0-9_-]/g,'_')}-animation.${clip.extension}`}>Download recording ({clip.extension.toUpperCase()})</a>}<p className="property-description">Canvas only, no audio. Up to 60 seconds / 50 MB. A still model starts turntable automatically.</p>{!supported&&<p className="property-description">Recording requires browser canvas/MediaRecorder support.</p>}{error&&<p role="alert" className="form-error">{error}</p>}</div>;
}
