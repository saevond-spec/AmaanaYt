'use strict';
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
function count(value){
 if(typeof value!=='string'&&typeof value!=='number')return null;
 return /^\d{1,15}$/.test(String(value))?String(value):null;
}
function channelSample(channel){
 if(channel?.id!==CHANNEL)return null;
 const s=channel.statistics||{};
 const views=count(s.viewCount);
 if(views===null)return null;
 return {subjectId:CHANNEL,views,subscribers:s.hiddenSubscriberCount===false?count(s.subscriberCount):null,publicVideos:count(s.videoCount)};
}
function videoSamples(channelId,items){
 if(channelId!==CHANNEL||!Array.isArray(items)||items.length>50)throw Error('Invalid growth sample scope');
 const result=[],seen=new Set();
 for(const item of items){
  if(!/^[A-Za-z0-9_-]{11}$/.test(item?.id||'')||item.snippet?.channelId!==CHANNEL||item.status?.privacyStatus!=='public'||seen.has(item.id))continue;
  const views=count(item.statistics?.viewCount);
  if(views===null)continue;
  seen.add(item.id);result.push({subjectId:item.id,views,subscribers:null,publicVideos:null});
 }
 return result;
}
function summarizeGrowth(rows,now=Date.now()){
 if(!Array.isArray(rows)||rows.length>10002)throw Error('Growth sample coverage exceeded bound');
 const grouped=new Map();
 for(const r of rows){
  if(!r||!(r.subjectId===CHANNEL||/^[A-Za-z0-9_-]{11}$/.test(r.subjectId||''))||count(r.views)===null)continue;
  const at=Date.parse(r.sampledAt);
  if(!Number.isFinite(at)||at>now)continue;
  if(!grouped.has(r.subjectId))grouped.set(r.subjectId,[]);
  grouped.get(r.subjectId).push({...r,at});
 }
 let channel=null,observed=0,comparable=0,net=0,corrections=0,top=[];
 for(const [id,history] of grouped){
  history.sort((a,b)=>b.at-a.at);
  const latest=history[0];
  if(now-latest.at>48*3600000)continue;
  const previous=history.find(r=>latest.at-r.at>=20*3600000&&latest.at-r.at<=8*86400000);
  const change=previous?Number(latest.views)-Number(previous.views):null;
  const elapsedHours=previous?(latest.at-previous.at)/3600000:null;
  const dailyNet=previous?Math.round(change*24/elapsedHours):null;
  if(id===CHANNEL){
   channel={observedAt:new Date(latest.at).toISOString(),reportedLifetimeViews:latest.views,reportedSubscribers:count(latest.subscribers),reportedPublicVideos:count(latest.publicVideos),netCounterChange:change,elapsedHours,estimatedNetChangePerDay:dailyNet,subscriberCounterChange:previous&&count(previous.subscribers)!==null&&count(latest.subscribers)!==null?Number(latest.subscribers)-Number(previous.subscribers):null};
   continue;
  }
  observed++;
  if(!previous)continue;
  comparable++;net+=dailyNet;
  if(change<0)corrections++;
  if(change>0)top.push({videoId:id,netCounterChange:change,elapsedHours,estimatedNetChangePerDay:dailyNet});
 }
 top.sort((a,b)=>b.estimatedNetChangePerDay-a.estimatedNetChangePerDay||a.videoId.localeCompare(b.videoId));
 return {scope:'owned_public_video_samples',channel,freshPublicVideoSamples:observed,comparablePublicVideoSamples:comparable,matchedSampleNetChangePerDay:comparable?net:null,negativeCounterChanges:corrections,topGrowingVideos:top.slice(0,5),impressions:null,ctr:null,retention:null};
}
module.exports={CHANNEL,channelSample,videoSamples,summarizeGrowth};
