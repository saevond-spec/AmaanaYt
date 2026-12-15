'use strict';
const {youtubeSearchComparisonWindows}=require('./youtube-search-performance');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
function summarize(rows){
 if(!Array.isArray(rows)||rows.length>100)throw Error('Invalid traffic report');
 if(!rows.length)return null;
 const counts={suggested:null,homepageAndSubscriptions:null,shortsFeed:null};let total=0;
 const seen=new Set();
 for(const row of rows){
  if(!Array.isArray(row)||typeof row[0]!=='string'||seen.has(row[0]))throw Error('Invalid traffic row');
  seen.add(row[0]);
  const n=typeof row[1]==='number'?row[1]:typeof row[1]==='string'&&/^\d+$/.test(row[1])?Number(row[1]):NaN;
  if(!Number.isSafeInteger(n)||n<0)throw Error('Invalid view count');
  total+=n;if(!Number.isSafeInteger(total))throw Error('Overflow');
  if(row[0]==='RELATED_VIDEO')counts.suggested=n;
  if(row[0]==='SUBSCRIBER')counts.homepageAndSubscriptions=n;
  if(row[0]==='SHORTS')counts.shortsFeed=n;
 }
 return {...counts,reportedTrafficViews:total,coverage:'reported_rows_only'};
}
function compare(current,previous){
 if(!current||!previous)return null;
 return Object.fromEntries(['suggested','homepageAndSubscriptions','shortsFeed'].map(k=>{
  const a=current[k],b=previous[k];
  if(a===null||b===null)return [k,{current:a,previous:b,change:null,relativeChange:null,state:'not_reported'}];
  return [k,{current:a,previous:b,change:a-b,relativeChange:b>=30?(a-b)/b:null,
   state:a+b<100?'insufficient_volume':a===b?'unchanged':a>b?'increased':'decreased'}];
 }));
}
function createOrbit({store,youtube,clock=Date.now,logger=console}){
 let busy=false,next=0;
 async function run(){
  const now=clock();
  if(busy||now<next)return {state:'not_due'};
  busy=true;next=now+3600000;
  try{
   const day=new Date(now).toISOString().slice(0,10);
   if(!await store.claimOrbitDay(day)){next=now+3600000;return {state:'already_checked'};}
   next=now+86400000;
   const windows=youtubeSearchComparisonWindows(new Date(now),3,28);
   let report={name:'Orbit',checkedAt:new Date(now).toISOString(),windows,state:'unavailable',automaticEdits:false,attributionVerified:false,dataApiCalls:0,analyticsChannelId:CHANNEL,authorizationBoundary:'explicit_channel_ownership_enforced_by_analytics'};
   try{
    if(!await youtube.hasAnalyticsReadAccess())report.state='analytics_authorization_required';
    else{
     // The Analytics endpoint itself enforces ownership of the pinned channel.
     // Never substitute channel==MINE or consult the Data API for this report.
     {
      const rows=await Promise.all([windows.current,windows.previous].map(w=>youtube.orbitTrafficReport(w.startDate,w.endDate,CHANNEL)));
      const current=summarize(rows[0]),previous=summarize(rows[1]);
      const changes=compare(current,previous);
      report={...report,state:changes?'observed':'insufficient_data',current,previous,changes,
       reviewQueue:changes?Object.entries(changes).filter(([,v])=>v.state==='decreased').map(([source])=>({source,action:source==='shortsFeed'?'review_opening_hook_and_retention':'review_audience_fit_and_packaging',mode:'review_only'})):[],
       missingMetrics:['impressions','ctr','retention','pure_homepage','per_video_recommendation_attribution']};
     }
    }
   }catch{report.state='analytics_unavailable';}
   await store.saveOrbitReport(report);
   logger.info?.(JSON.stringify({event:'amaana_orbit_recommendation',state:report.state,checkedAt:report.checkedAt}));
   return {state:report.state};
  }catch{logger.warn?.('Amaana Orbit check unavailable');return {state:'unavailable'};}
  finally{busy=false;}
 }
 return {run,status:async()=>await store.getOrbitReport()||{name:'Orbit',state:'awaiting_first_check',automaticEdits:false}};
}
module.exports={createOrbit,summarize,compare};
