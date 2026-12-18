'use strict';
const {CHANNEL}=require('./channel-growth-tracking');
// Turn observed owned-video counter changes into a bounded review queue.
// Do not infer retention, current-hour velocity or causality from lifetime counters.
function growthReviewPlan(growth){
 const comparable=growth?.comparablePublicVideoSamples;
 const observed=growth?.freshPublicVideoSamples;
 const coverage=Number.isSafeInteger(observed)&&observed>0&&Number.isSafeInteger(comparable)&&
   comparable>=0&&comparable<=observed?comparable/observed:null;
 const seen=new Set(),candidates=[];
 // A short-window observation is a review lead, not a proven creative outcome.
 const hourly=growth?.shortWindowComparableVideos;
 if(Number.isSafeInteger(hourly)&&hourly>0&&Number.isSafeInteger(observed)&&hourly<=observed){
  for(const item of (Array.isArray(growth.shortWindowGrowth)?growth.shortWindowGrowth:[]).slice(0,10)){
   if(!/^[A-Za-z0-9_-]{11}$/.test(item?.videoId||'')||seen.has(item.videoId)||
      !Number.isSafeInteger(item.netViews)||item.netViews<3||
      !Number.isFinite(item.windowHours)||item.windowHours<0.5||item.windowHours>3||
      !Number.isSafeInteger(item.observedViews)||item.observedViews<item.netViews)continue;
   const end=Date.parse(item.observedAt),start=Date.parse(item.previousObservedAt);
   if(!Number.isFinite(end)||!Number.isFinite(start)||Math.abs((end-start)/3600000-item.windowHours)>1e-6)continue;
   seen.add(item.videoId);
   candidates.push({videoId:item.videoId,observedNetViews:item.netViews,windowHours:item.windowHours,
     averageNetViewsPerHour:Number((item.netViews/item.windowHours).toFixed(3)),
     evidenceWindow:'short_window',observedAt:item.observedAt,
     action:'review_verified_footage_for_followup_or_short',mode:'review_only'});
  }
 }
 if(coverage!==null&&comparable>=3){
  for(const item of (Array.isArray(growth.topGrowingVideos)?growth.topGrowingVideos:[]).slice(0,5)){
   if(!/^[A-Za-z0-9_-]{11}$/.test(item?.videoId||'')||seen.has(item.videoId)||
     !Number.isSafeInteger(item.netCounterChange)||item.netCounterChange<3||
     !Number.isFinite(item.elapsedHours)||item.elapsedHours<20||item.elapsedHours>192)continue;
   seen.add(item.videoId);
   candidates.push({videoId:item.videoId,observedNetViews:item.netCounterChange,windowHours:item.elapsedHours,
     averageNetViewsPerHour:Number((item.netCounterChange/item.elapsedHours).toFixed(3)),
     action:'review_verified_footage_for_followup_or_short',mode:'review_only'});
  }
 }
 candidates.sort((a,b)=>b.averageNetViewsPerHour-a.averageNetViewsPerHour||a.videoId.localeCompare(b.videoId));
 const actions=[];
 const hourlyCoverage=Number.isSafeInteger(hourly)&&hourly>=0&&Number.isSafeInteger(observed)&&observed>0&&hourly<=observed?hourly/observed:null;
 if(hourlyCoverage===null||hourly<3)actions.push('collect_distinct_recent_hourly_observations');
 if(coverage===null||comparable<3||coverage<0.5)actions.push('collect_more_comparable_owned_video_samples');
 if(growth?.ctr==null||growth?.impressions==null)actions.push('obtain_authorized_impressions_and_ctr');
 if(growth?.retention==null)actions.push('obtain_authorized_retention');
 if(Number.isSafeInteger(growth?.negativeCounterChanges)&&growth.negativeCounterChanges>0)
   actions.push('review_counter_corrections_before_attributing_growth');
 return {state:candidates.length?'review_candidates_available':'insufficient_positive_evidence',
   coverage,hourlyCoverage,hourlyState:hourlyCoverage!==null&&hourly>=3?'comparable_samples_observed':'insufficient_hourly_samples',scope:'observed_owned_public_video_subset',metric:'average_net_counter_change_per_hour_not_live_vph',
   candidates:candidates.slice(0,10),actions,automaticEdits:false,attributionVerified:false};
}
// Conditional pace scenarios based solely on a recent owned-channel counter pair.
// These are arithmetic scenarios, not predicted views or promised growth.
function growthTargetScenarios(growth,now=Date.now(),target=1000000){
 const channel=growth?.channel;
 const count=channel?.reportedLifetimeViews;
 const views=typeof count==='string'&&/^\d{1,15}$/.test(count)?Number(count):count;
 const observedAt=Date.parse(channel?.observedAt||'');
 const age=now-observedAt;
 const valid=Number.isSafeInteger(views)&&views>=0&&Number.isSafeInteger(target)&&target>0&&
  Number.isFinite(age)&&age>=0&&age<=48*3600000;
 const base={targetLifetimeViews:target,reportedLifetimeViews:valid?views:null,
  remainingViews:valid?Math.max(0,target-views):null,observedAt:valid?channel.observedAt:null,
  scope:'owned_channel_lifetime_counter',forecastValidated:false,attributionVerified:false,automaticEdits:false,
  semantics:'conditional_arithmetic_not_predicted_growth'};
 if(!valid)return {...base,state:'missing_fresh_baseline',scenarios:[]};
 if(views>=target)return {...base,state:'target_already_observed',scenarios:[]};
 const change=channel.netCounterChange,hours=channel.elapsedHours;
 if(!Number.isSafeInteger(change)||change<=0||change>views||
    !Number.isFinite(hours)||hours<20||hours>192)return {...base,state:'insufficient_positive_counter_evidence',scenarios:[]};
 const daily=change*24/hours;
 return {...base,state:'conditional_pace_available',counterWindowHours:hours,observedNetCounterChange:change,
  observedAverageNetViewsPerDay:Number(daily.toFixed(2)),scenarios:[.5,1,2].map(multiplier=>{
   const pace=daily*multiplier;
   return {multiplier,assumedNetViewsPerDay:Number(pace.toFixed(2)),daysToTarget:Math.ceil((target-views)/pace)};
  }),requiredNetViewsPerDay:[30,90,365].map(days=>({days,viewsPerDay:Math.ceil((target-views)/days)}))};
}

function createBloom({store,youtube=null,clock=Date.now,logger=console}){
 let busy=false,next=0;
 async function run(){
  const now=clock();if(busy||now<next)return {state:'not_due'};
  busy=true;next=now+3600000;
  try{
   // Avoid competing for a saturated pool. Retry on the next existing tick.
   const pool=store.pool;
   if(pool&&(!Number.isInteger(pool.waitingCount)||pool.waitingCount>0||
      (pool.totalCount>0&&pool.idleCount===0))){next=now+300000;return {state:'storage_busy'};}
   const hour=new Date(now).toISOString().slice(0,13);
   if(!await store.claimBloomHour(hour))return {state:'already_checked'};
   const growth=await store.growthTrackingCoverage(CHANNEL);
   const reviewPlan=growthReviewPlan(growth);
   const state=growth.channel||growth.freshPublicVideoSamples>0?'cached_evidence_observed':'no_fresh_cached_evidence';
   let audience=null,analyticsApiCalls=0;
   if(youtube&&typeof youtube.bloomAudienceReport==='function'&&typeof store.claimBloomAudienceDay==='function'){
    try{
     audience=await store.getBloomAudienceReport();
     const sync=await store.getSeoSyncState();
     const day=new Date(now).toISOString().slice(0,10);
     if(sync?.channelId===CHANNEL&&await store.claimBloomAudienceDay(day)){
      const result=await youtube.bloomAudienceReport(now,reviewPlan.candidates[0]?.videoId);
      analyticsApiCalls=Number.isSafeInteger(result.analyticsApiCalls)&&result.analyticsApiCalls>=0&&result.analyticsApiCalls<=2?result.analyticsApiCalls:0;
      audience={...result,checkedAt:new Date(now).toISOString()};
      await store.saveBloomAudienceReport(audience);
     }
    }catch{audience={state:'audience_check_unavailable',checkedAt:new Date(now).toISOString()};}
   }
   let reach=null,reportingApiCalls=0;
   if(youtube&&typeof youtube.bloomReachReport==='function'&&typeof store.claimBloomReachDay==='function'){
    try{
     reach=await store.getBloomReachReport();
     const sync=await store.getSeoSyncState(),day=new Date(now).toISOString().slice(0,10);
     if(sync?.channelId===CHANNEL&&await store.claimBloomReachDay(day)){
      const result=await youtube.bloomReachReport(()=>store.claimBloomReachCreate());
      reportingApiCalls=Number.isSafeInteger(result.reportingApiCalls)?result.reportingApiCalls:0;
      reach={...result,checkedAt:new Date(now).toISOString()};
      await store.saveBloomReachReport(reach);
     }
    }catch{reach={state:'reach_check_unavailable',checkedAt:new Date(now).toISOString()};}
   }
   // Opt-in monetary report: no Data API units, no raw revenue in logs.
   let monetaryEvidenceState='not_checked';
   if(youtube&&typeof youtube.monetaryEvidenceReport==='function'&&typeof store.claimMonetaryEvidenceDay==='function'){
    try{
     const scope=require('./monetary-evidence');
     const sync=await store.getSeoSyncState();
     if(sync?.channelId!==CHANNEL)monetaryEvidenceState='channel_unverified';
     else if(!scope.hasMonetaryScope(await store.getTokens()))monetaryEvidenceState='monetary_authorization_required';
     else if(await store.claimMonetaryEvidenceDay(new Date(now).toISOString().slice(0,10))){
      const evidence=await youtube.monetaryEvidenceReport(now);
      monetaryEvidenceState=evidence.state;
      const prior=await store.getMonetaryEvidenceReport();
      await store.saveMonetaryEvidenceReport({latestAttempt:{state:evidence.state,checkedAt:new Date(now).toISOString(),analyticsApiCalls:evidence.analyticsApiCalls},
       lastSuccessful:evidence.state==='reported'?{...evidence,checkedAt:new Date(now).toISOString()}:prior?.lastSuccessful||null});
      analyticsApiCalls+=evidence.analyticsApiCalls===1?1:0;
     }else monetaryEvidenceState='already_checked';
    }catch{monetaryEvidenceState='report_unavailable';}
   }
   const report={name:'Bloom',state,monetaryEvidenceState,checkedAt:new Date(now).toISOString(),growth,reviewPlan,targetScenarios:growthTargetScenarios(growth,now),audience,reach,reportingApiCalls,
    viralMomentEvidence:{hourlyState:reviewPlan.hourlyState,retentionState:audience?.retentionCurve?.state||'not_observed',retentionVideoId:audience?.retentionCurve?.videoId||null,retentionReviewLeadCount:audience?.retentionCurve?.state==='reported'&&Array.isArray(audience.retentionCurve.reviewLeads)?audience.retentionCurve.reviewLeads.length:0,semanticGameplayVerified:false,timestampVerified:false,learningValidated:false},
    dataApiCalls:0,analyticsApiCalls,automaticPublication:false,liveRefresh:false,attributionVerified:false};
   await store.saveBloomReport(report);
   logger.info?.(JSON.stringify({event:'amaana_bloom_local_growth',state,checkedAt:report.checkedAt,freshPublicVideoSamples:growth.freshPublicVideoSamples,comparablePublicVideoSamples:growth.comparablePublicVideoSamples,audienceState:audience?.state||null,reachState:reach?.state||null,monetaryEvidenceState,reportingApiCalls,viralMomentEvidence:report.viralMomentEvidence}));
   return {state};
  }catch{logger.warn?.('Amaana Bloom local growth unavailable');return {state:'unavailable'};}
  finally{busy=false;}
 }
 return {run,status:async()=>await store.getBloomReport()||{name:'Bloom',state:'awaiting_first_check',automaticPublication:false}};
}
module.exports={createBloom,growthReviewPlan,growthTargetScenarios};
