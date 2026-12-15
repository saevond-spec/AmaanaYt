'use strict';
const TARGET='UC8C-RJ78JgAYHcNzptz2r7w',REPORT_TYPE='channel_reach_basic_a1',MAX_BYTES=2*1024*1024;
const HEADERS=['date','channel_id','video_id','video_thumbnail_impressions','video_thumbnail_impressions_ctr'];
function day(value){
 const raw=String(value||'');
 const date=/^\d{8}$/.test(raw)?raw.slice(0,4)+'-'+raw.slice(4,6)+'-'+raw.slice(6):raw;
 if(!/^\d{4}-\d{2}-\d{2}$/.test(date))return null;
 const d=new Date(date+'T00:00:00Z');
 return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===date?date:null;
}
function parseReachReport(csv,targets){
 if(typeof csv!=='string'||Buffer.byteLength(csv)>MAX_BYTES||!Array.isArray(targets))throw Error('Invalid reach report');
 const allowed=new Set(targets.filter(id=>/^[A-Za-z0-9_-]{11}$/.test(id)));
 const lines=csv.replace(/^\uFEFF/,'').trim().split(/\r?\n/);
 const cells=line=>line.split(',').map(s=>s.trim().replace(/^"([^"]*)"$/,'$1'));
 const header=cells(lines.shift()||'');
 if(header.length!==HEADERS.length||new Set(header).size!==HEADERS.length||!HEADERS.every(h=>header.includes(h)))throw Error('Unexpected reach report schema');
 const pos=Object.fromEntries(header.map((name,i)=>[name,i]));
 const rows=[],seen=new Set();
 for(const line of lines){
  if(!line.trim())continue;
  const c=cells(line);
  if(c.length!==HEADERS.length)throw Error('Malformed reach report row');
  if(c[pos.channel_id]!==TARGET||!allowed.has(c[pos.video_id]))continue;
  const date=day(c[pos.date]),videoId=c[pos.video_id],rawImpressions=c[pos.video_thumbnail_impressions],rawCtr=c[pos.video_thumbnail_impressions_ctr];
  if(!date||!/^\d+$/.test(rawImpressions)||!Number.isSafeInteger(Number(rawImpressions))||
   rawCtr!==''&&(!/^\d+(?:\.\d+)?$/.test(rawCtr)||Number(rawCtr)>100))throw Error('Invalid reach metrics');
  const key=date+':'+videoId;
  if(seen.has(key))throw Error('Duplicate reach report row');
  seen.add(key);
  rows.push({date,videoId,impressions:Number(rawImpressions),providerCtr:rawCtr===''?null:Number(rawCtr)});
 }
 return rows;
}
function summarizeReach(rows){
 const impressions=rows.reduce((s,r)=>s+r.impressions,0);
 const eligible=rows.filter(r=>r.providerCtr!==null&&r.impressions>0);
 const ctrImpressions=eligible.reduce((s,r)=>s+r.impressions,0);
 const weightedCtr=ctrImpressions?eligible.reduce((s,r)=>s+r.impressions*r.providerCtr,0)/ctrImpressions:null;
 return {samples:rows.length,impressions,ctrImpressions,weightedProviderCtr:weightedCtr,
  ctrUnit:'provider_native',variantAttributionVerified:false,causalLiftVerified:false};
}
async function readBoundedCsv(response){
 if(!response.ok)throw Object.assign(Error('reach_report_http_error'),{status:response.status});
 if(Number(response.headers?.get?.('content-length')||0)>MAX_BYTES||!response.body?.getReader)throw Error('Reach report exceeds byte budget');
 const reader=response.body.getReader(),chunks=[];let bytes=0;
 try{
  while(true){const {done,value}=await reader.read();if(done)break;
   bytes+=value.byteLength;if(bytes>MAX_BYTES)throw Error('Reach report exceeds byte budget');
   chunks.push(Buffer.from(value));
  }
 }finally{await reader.cancel().catch(()=>{});}
 return Buffer.concat(chunks).toString('utf8');
}
async function runLumenReachFeedback({store,youtube,channelId,now=Date.now}){
 const report={state:'unavailable',publication:false,additionalAiCalls:0,variantAttributionVerified:false};
 if(channelId!==TARGET||typeof store?.listLumenReachTargets!=='function'||typeof store?.claimLumenReachRun!=='function'||typeof store?.saveLumenReachRows!=='function'||typeof youtube?.lumenReachReport!=='function')return report;
 const targets=await store.listLumenReachTargets(TARGET);
 if(!targets.length)return {...report,state:'no_accepted_thumbnail'};
 if(!await store.claimLumenReachRun(TARGET,new Date(now()).toISOString().slice(0,10)))return {...report,state:'daily_budget'};
 try{
  const result=await youtube.lumenReachReport();
  if(result.state!=='ready')return {...report,state:result.state};
  const rows=parseReachReport(result.csv,targets);
  if(rows.some(r=>r.date!==result.date))throw Error('Reach report date mismatch');
  let watchTimeSamples=0;
  if(rows.length&&typeof youtube.lumenReachWatchTime==='function'){
   const sample=rows.slice().sort((a,b)=>b.impressions-a.impressions||a.videoId.localeCompare(b.videoId))[0];
   try{
    const watch=await youtube.lumenReachWatchTime(sample.videoId,sample.date);
    if(watch?.scope==='all_traffic'&&['views','watchTimeMinutes','averageViewDurationSeconds'].every(k=>Number.isFinite(watch[k])&&watch[k]>=0)){
     sample.watchTime=watch;watchTimeSamples=1;
    }
   }catch{}
  }
  const saved=await store.saveLumenReachRows(TARGET,rows,result.reportId);
  return {...report,state:'observed',saved,watchTimeSamples,...summarizeReach(rows)};
 }catch(error){return {...report,state:[401,403,429].includes(Number(error.status))?'provider_'+error.status:'report_unavailable'};}
}
module.exports={TARGET,REPORT_TYPE,MAX_BYTES,day,parseReachReport,summarizeReach,readBoundedCsv,runLumenReachFeedback};
