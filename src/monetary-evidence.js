'use strict';
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
const SCOPE='https://www.googleapis.com/auth/yt-analytics-monetary.readonly';
const METRICS='views,estimatedRevenue,estimatedAdRevenue,monetizedPlaybacks,adImpressions';
function hasMonetaryScope(tokens){
 return typeof tokens?.scope==='string'&&tokens.scope.split(/\s+/).includes(SCOPE);
}
function monetaryQuery(now){
 if(!Number.isFinite(now))throw Error('Invalid report clock');
 const day=86400000,end=Math.floor(now/day)*day-3*day;
 return {ids:'channel=='+CHANNEL,startDate:new Date(end-27*day).toISOString().slice(0,10),endDate:new Date(end).toISOString().slice(0,10),dimensions:'video',metrics:METRICS,sort:'-estimatedRevenue',maxResults:200,currency:'USD'};
}
function parseMonetaryReport(data,query){
 const expected=['video',...METRICS.split(',')];
 const headers=data?.columnHeaders;
 if(!Array.isArray(headers)||headers.length!==expected.length||headers.some((h,i)=>h?.name!==expected[i]||h.columnType!==(i?'METRIC':'DIMENSION')))return null;
 const rows=data.rows===undefined?[]:data.rows;
 if(!Array.isArray(rows)||rows.length>200)return null;
 const seen=new Set(),videos=[];
 for(const row of rows){
  if(!Array.isArray(row)||row.length!==6)return null;
  const [videoId,views,revenue,adRevenue,playbacks,impressions]=row;
  if(typeof videoId!=='string'||!/^[A-Za-z0-9_-]{11}$/.test(videoId)||seen.has(videoId)||
    ![views,playbacks,impressions].every(n=>Number.isSafeInteger(n)&&n>=0)||
    ![revenue,adRevenue].every(n=>typeof n==='number'&&Number.isFinite(n)))return null;
  seen.add(videoId);
  videos.push({videoId,views,estimatedRevenue:revenue,estimatedAdRevenue:adRevenue,monetizedPlaybacks:playbacks,adImpressions:impressions,
   historicalAdActivity:adRevenue>0||playbacks>0||impressions>0,currentMonetizationVerified:false});
 }
 return {state:'reported',scope:'owned_channel_top_200_not_census',startDate:query.startDate,endDate:query.endDate,currency:'USD',
  videos,returnedVideos:videos.length,historicalAdActivityVideos:videos.filter(v=>v.historicalAdActivity).length,currentMonetizationVerified:false,automaticActivation:false,coverageComplete:false};
}
module.exports={CHANNEL,SCOPE,hasMonetaryScope,monetaryQuery,parseMonetaryReport};
