'use strict';
const {CHANNEL}=require('./channel-growth-tracking');
function audienceQuery(now){
 if(!Number.isFinite(now))throw Error('Invalid audience report clock');
 // Exclude newest three UTC calendar days to reduce partial reporting.
 const day=86400000,end=Math.floor(now/day)*day-3*day;
 return {ids:'channel=='+CHANNEL,startDate:new Date(end-27*day).toISOString().slice(0,10),
  endDate:new Date(end).toISOString().slice(0,10),metrics:'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage'};
}
function parseAudienceReport(data,query){
 const expected=query.metrics.split(',');
 if(!Array.isArray(data?.columnHeaders)||data.columnHeaders.length!==expected.length||
    data.columnHeaders.some((h,i)=>h.name!==expected[i]||h.columnType!=='METRIC')||
    !Array.isArray(data.rows)||data.rows.length!==1||!Array.isArray(data.rows[0])||data.rows[0].length!==4)return null;
 const [views,minutes,seconds,percentage]=data.rows[0];
 if(!Number.isSafeInteger(views)||views<=0||![minutes,seconds,percentage].every(x=>typeof x==='number'&&Number.isFinite(x)&&x>=0))return null;
 return {state:'reported',scope:'owned_channel_aggregate',startDate:query.startDate,endDate:query.endDate,
  views,estimatedMinutesWatched:minutes,averageViewDurationSeconds:seconds,averageViewPercentage:percentage,
  retentionCurve:null,impressions:null,ctr:null,attributionVerified:false};
}
module.exports={audienceQuery,parseAudienceReport};
