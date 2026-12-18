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
// A per-video organic retention report is a coarse review lead, not a verified timestamp.
function retentionQuery(now,videoId){
 if(typeof videoId!=='string'||!(/^[A-Za-z0-9_-]{11}$/).test(videoId))throw Error('Invalid retention video ID');
 const {ids,startDate,endDate}=audienceQuery(now);
 return {ids,startDate,endDate,dimensions:'elapsedVideoTimeRatio',metrics:'audienceWatchRatio,relativeRetentionPerformance',filters:'video=='+videoId+';audienceType==ORGANIC'};
}
function parseRetentionReport(data,query){
 const headers=['elapsedVideoTimeRatio','audienceWatchRatio','relativeRetentionPerformance'];
 const match=/^video==([A-Za-z0-9_-]{11});audienceType==ORGANIC$/.exec(query?.filters||'');
 if(!match||query.ids!=='channel=='+CHANNEL||!Array.isArray(data?.columnHeaders)||data.columnHeaders.length!==3||
  data.columnHeaders.some((h,i)=>h?.name!==headers[i]||h.columnType!==(i?'METRIC':'DIMENSION'))||
  !Array.isArray(data.rows)||data.rows.length!==100)return null;
 const rows=data.rows;
 if(rows.some((r,i)=>!Array.isArray(r)||r.length!==3||!r.every(Number.isFinite)||
  Math.abs(r[0]-(i+1)/100)>1e-6||r[1]<0||r[2]<0||r[2]>1))return null;
 const peaks=[];
 for(let i=2;i<98;i++){
  const r=rows[i],baseline=(rows[i-2][1]+rows[i+2][1])/2,contrast=r[1]-baseline;
  if(r[1]<=1||contrast<.15||r[2]<.5||r[1]<rows[i-1][1]||r[1]<rows[i+1][1])continue;
  peaks.push({startRatio:i/100,endRatio:(i+1)/100,audienceWatchRatio:r[1],relativeRetentionPerformance:r[2],contrast:Number(contrast.toFixed(4)),timestampVerified:false});
 }
 peaks.sort((a,b)=>b.contrast-a.contrast||a.startRatio-b.startRatio);
 const selected=[];
 for(const p of peaks){if(selected.some(x=>Math.abs(x.startRatio-p.startRatio)<.0299))continue;selected.push(p);if(selected.length===3)break;}
 return {state:'reported',videoId:match[1],scope:'owned_video_organic_retention',startDate:query.startDate,endDate:query.endDate,
  bucketCount:100,reviewLeads:selected,semanticGameplayVerified:false,timestampVerified:false,viralProbability:null,automaticPublication:false};
}
module.exports={audienceQuery,parseAudienceReport,retentionQuery,parseRetentionReport};
