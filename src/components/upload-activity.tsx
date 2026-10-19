'use client';
import {useEffect,useState} from 'react';
export type ActivityDay={day:string;uploads:number};
export function activityCalendar(activity:ActivityDay[],today=new Date()){
  const end=new Date(Date.UTC(today.getUTCFullYear(),today.getUTCMonth(),today.getUTCDate()));
  const start=new Date(end);start.setUTCDate(start.getUTCDate()-364);const padding=start.getUTCDay();
  const counts=new Map(activity.map(d=>[d.day,Number(d.uploads)]));
  const days:Array<{day:string;count:number}|null>=Array(padding).fill(null);
  for(let i=0;i<365;i++){const date=new Date(start);date.setUTCDate(date.getUTCDate()+i);const day=date.toISOString().slice(0,10);days.push({day,count:counts.get(day)||0});}
  return days;
}
export function UploadActivity({profileId,own=false}:{profileId:string;own?:boolean}){
  const [days,setDays]=useState<ActivityDay[]>([]),[error,setError]=useState(''),[loading,setLoading]=useState(true);
  useEffect(()=>{const abort=new AbortController();setLoading(true);fetch(`/api/activity/${profileId}`,{signal:abort.signal,cache:'no-store'}).then(async r=>{const d=await r.json();if(!r.ok)throw Error(d.error);setDays(d.days);}).catch(e=>{if(!abort.signal.aborted)setError(e.message);}).finally(()=>{if(!abort.signal.aborted)setLoading(false);});return()=>abort.abort();},[profileId,own]);
  const calendar=activityCalendar(days),total=calendar.reduce((n,d)=>n+(d?.count||0),0);
  return <section className="upload-activity" aria-label="Upload activity"><header><h2>Upload activity</h2><span>{total} {own?'uploads':'public uploads'} · past year</span></header>{error?<p role="alert">{error}</p>:loading?<p role="status">Loading upload history…</p>:<><div className="activity-scroll"><div className="activity-grid" role="img" aria-label={`${total} ${own?'uploads':'public uploads'} in the past 365 days`}>{calendar.map((d,i)=><span key={d?.day||i} className={`activity-day level-${!d?0:Math.min(d.count,4)}`} style={!d?{visibility:'hidden'}:undefined} title={d?`${d.day}: ${d.count} upload${d.count===1?'':'s'} (UTC)`:''} data-date={d?.day} data-count={d?.count}/>)}</div></div><footer><small>{own?'Your private history includes successful uploads, even after deletion.':'Only currently public models contribute here. Private and unlisted uploads stay hidden.'} Dates use UTC.</small><div className="activity-key">Less {[0,1,2,3,4].map(n=><i key={n} className={`activity-day level-${n}`}/>)} More</div></footer><details><summary>Accessible daily upload totals</summary><ul>{days.length?days.map(d=><li key={d.day}>{d.day}: {d.uploads} uploads</li>):<li>No uploads yet.</li>}</ul></details></>}</section>;
}
