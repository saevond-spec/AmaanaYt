'use strict';
const {createHash}=require('node:crypto');
const {signal}=require('./sentinel-reputation');
const {getYouTubeDataApiQuotaBlock,isYouTubeQuotaError,youtubeQuotaDate}=require('./youtube-quota');
const DAY=86400000;
function summarize(rows,now,previous){
 if(!Array.isArray(rows))throw Error('Invalid comment response');
 const seen=new Set(Array.isArray(previous?.seen)?previous.seen:[]),findings=[],counts={};
 let reviewed=0;
 for(const row of rows.slice(0,25)){
  const t=Date.parse(row?.date||'');
  if(!/^[A-Za-z0-9_-]{11}$/.test(row?.videoId||'')||!/^[A-Za-z0-9_.-]{1,120}$/.test(row?.commentId||'')||typeof row?.text!=='string'||!Number.isFinite(t)||t>now+60000||now-t>30*DAY)continue;
  reviewed++;
  const id=createHash('sha256').update(row.videoId+':'+row.commentId).digest('hex');
  if(seen.has(id))continue;
  seen.add(id);const classification=signal(row.text);
  counts[classification]=(counts[classification]||0)+1;
  findings.push({id,source:'youtube',url:'https://www.youtube.com/watch?v='+row.videoId+'&lc='+encodeURIComponent(row.commentId),date:new Date(t).toISOString(),signal:classification,confidence:'unverified_keyword_signal'});
 }
 return {reviewed,counts,newMentions:findings,seen:[...seen].slice(-500)};
}
function createSentinelYoutube({store,youtube,clock=Date.now,quotaBlock=getYouTubeDataApiQuotaBlock,logger=console}){
 let busy=false,next=0,latestState='awaiting_check';
 async function run(){
  const now=clock();if(busy||now<next)return {state:'not_due'};
  busy=true;next=now+15*60000;
  try{
   const hold=await quotaBlock(store,now);
   if(hold){latestState='quota_hold';return {state:latestState};}
   const day=youtubeQuotaDate(now);
   if(!await store.claimSentinelYoutubeDay(day))return {state:'already_checked'};
   const previous=await store.getSentinelYoutubeReport();
   const rows=await youtube.sentinelPublicComments();
   const data=summarize(rows,now,previous);
   const report={...data,source:'youtube',state:'observed',checkedAt:new Date(now).toISOString(),coverage:'up_to_25_recent_published_top_level_threads_on_public_main_channel_videos',automaticPosting:false,automaticContact:false};
   await store.saveSentinelYoutubeReport(report);
   latestState='observed';
   logger.info?.(JSON.stringify({event:'amaana_sentinel_youtube',state:latestState,reviewed:data.reviewed,newMentions:data.newMentions.length,counts:data.counts}));
   return {state:latestState};
  }catch(error){
   latestState=isYouTubeQuotaError(error)||error?.code==='AMAANA_LOCAL_QUOTA_RESERVE'?'quota_hold':'unavailable';
   logger.info?.(JSON.stringify({event:'amaana_sentinel_youtube',state:latestState,httpStatus:Number(error?.response?.status||error?.status)||null}));
   return {state:latestState};
  }finally{busy=false;}
 }
 return {run,status:async()=>{const r=await store.getSentinelYoutubeReport();if(!r)return {source:'youtube',state:latestState,coverage:'unverified'};const {seen,...report}=r;return {...report,latestAttemptState:latestState};}};
}
module.exports={createSentinelYoutube,summarize};
