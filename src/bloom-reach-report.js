'use strict';
const {CHANNEL}=require('./channel-growth-tracking');
const TYPE='channel_reach_basic_a1',NAME='AmaanaYT Bloom Reach',MAX=2*1024*1024;
function parseReachCsv(csv){
 if(typeof csv!=='string'||Buffer.byteLength(csv)>MAX)throw Error('Reach report exceeds bound');
 const lines=csv.replace(/^\uFEFF/,'').trim().split(/\r?\n/);
 if(lines.shift()!=='date,channel_id,video_id,video_thumbnail_impressions,video_thumbnail_impressions_ctr'||lines.length>20000)throw Error('Unexpected reach schema');
 const seen=new Set(),rows=[];let day=null,total=0,weighted=0,measured=0;
 for(const line of lines){
  const fields=line.split(',');
  if(fields.length!==5)throw Error('Invalid reach row');
  const [date,channel,videoId,impressions,ctr]=fields;
  if(!/^(?:\d{4}-\d{2}-\d{2}|\d{8})$/.test(date)||channel!==CHANNEL||
    (videoId!==''&&!/^[A-Za-z0-9_-]{11}$/.test(videoId))||seen.has(videoId)||
    !/^\d{1,12}$/.test(impressions)||! /^(?:\d+(?:\.\d+)?|\.\d+)?$/.test(ctr))throw Error('Invalid reach scope or values');
  const dateKey=date.replace(/-/g,'');
  if(day!==null&&day!==dateKey)throw Error('Mixed report dates');day=dateKey;seen.add(videoId);
  const n=Number(impressions),rate=ctr===''?null:Number(ctr);
  if(rate!==null&&(!Number.isFinite(rate)||rate<0||rate>100))throw Error('Invalid CTR value');
  total+=n;if(!Number.isSafeInteger(total))throw Error('Reach count overflow');
  if(rate!==null&&n>0){weighted+=n*rate;measured+=n;}
  if(videoId)rows.push({videoId,impressions:n,reportedCtrValue:rate});
 }
 if(day===null)return null;
 rows.sort((a,b)=>b.impressions-a.impressions||a.videoId.localeCompare(b.videoId));
 return {date:day.slice(0,4)+'-'+day.slice(4,6)+'-'+day.slice(6),impressions:total,
  reportedWeightedCtrValue:measured===total&&total>0?weighted/total:null,
  ctrUnit:'provider_csv_scale_unconverted',ctrMeasuredImpressions:measured,
  videoRows:rows.length,topVideos:rows.slice(0,20),attributionVerified:false};
}
function safeDownloadUrl(value){
 const u=new URL(value);
 if(u.protocol!=='https:'||u.hostname!=='youtubereporting.googleapis.com'||u.port||u.username||u.password||u.hash||!u.pathname.startsWith('/v1/'))throw Error('Unexpected report download origin');
 return u.toString();
}
async function collectReach({client,claimCreate,download}){
 let calls=0;
 const invoke=async fn=>{calls++;return (await fn()).data;};
 const options={timeout:15000,retry:false};
 try{
  const jobs=await invoke(()=>client.jobs.list({pageSize:100},options));
  if(jobs.nextPageToken||!Array.isArray(jobs.jobs||[]))return {state:'job_inventory_incomplete',reportingApiCalls:calls};
  const matching=(jobs.jobs||[]).filter(j=>j.reportTypeId===TYPE&&!j.expireTime);
  if(matching.length>1)return {state:'multiple_reach_jobs',reportingApiCalls:calls};
  if(!matching.length){
   const types=await invoke(()=>client.reportTypes.list({pageSize:100},options));
   if(!(types.reportTypes||[]).some(t=>t.id===TYPE))return {state:'reach_report_type_unverified',reportingApiCalls:calls};
   if(!await claimCreate())return {state:'job_creation_previously_attempted',reportingApiCalls:calls};
   const job=await invoke(()=>client.jobs.create({requestBody:{reportTypeId:TYPE,name:NAME}},options));
   return {state:job?.id&&job.reportTypeId===TYPE?'job_created_waiting_for_report':'job_creation_unverified',reportingApiCalls:calls};
  }
  const job=matching[0];
  if(typeof job.id!=='string'||!job.id||job.id.length>256)return {state:'invalid_job_identity',reportingApiCalls:calls};
  const reports=await invoke(()=>client.jobs.reports.list({jobId:job.id,pageSize:100},options));
  if(reports.nextPageToken||!Array.isArray(reports.reports||[]))return {state:'report_inventory_incomplete',reportingApiCalls:calls};
  const valid=(reports.reports||[]).filter(r=>r.jobId===job.id&&typeof r.id==='string'&&Number.isFinite(Date.parse(r.startTime))&&Number.isFinite(Date.parse(r.endTime))&&Date.parse(r.endTime)>Date.parse(r.startTime)&&Date.parse(r.endTime)-Date.parse(r.startTime)<=26*3600000&&typeof r.downloadUrl==='string');
  valid.sort((a,b)=>Date.parse(b.startTime)-Date.parse(a.startTime)||Date.parse(b.createTime||0)-Date.parse(a.createTime||0));
  if(!valid.length)return {state:'waiting_for_report',reportingApiCalls:calls};
  const report=valid[0],url=safeDownloadUrl(report.downloadUrl);
  calls++;const csv=await download(url,MAX);
  const reach=parseReachCsv(csv);
  if(!reach)return {state:'report_empty',reportingApiCalls:calls};
  const expected=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(report.startTime));
  if(reach.date!==expected)return {state:'report_date_mismatch',reportingApiCalls:calls};
  return {state:'reported',...reach,reportId:report.id,reportingApiCalls:calls};
 }catch(error){
  const code=Number(error?.response?.status||error?.code);
  return {state:code===401||code===403?'reporting_access_denied':code===429?'reporting_rate_limited':'reporting_unavailable',reportingApiCalls:calls};
 }
}
module.exports={TYPE,parseReachCsv,safeDownloadUrl,collectReach};
