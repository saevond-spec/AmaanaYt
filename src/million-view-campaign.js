'use strict';
// Campaign accounting, not a prediction. Baseline is the observed vidIQ
// channel-wide lifetime counter on 2026-12-12, not a sum of cached videos.
const BASELINE=151073,TARGET=1000000,DAILY_SHORT_TARGET=5;
const baselineDate='2026-12-12';
function summarizeCampaign(stats,now=Date.now()){
 // Only a recent owned-channel counter is comparable to the channel baseline.
 // Never infer a channel counter by summing a partial set of video samples.
 const sample=stats?.channelCounter,at=Date.parse(sample?.observedAt||'');
 const raw=sample?.views;
 const views=(typeof raw==='string'||typeof raw==='number')&&/^\d{1,15}$/.test(String(raw))?Number(raw):null;
 const current=Number.isSafeInteger(views)&&views>=0&&Number.isFinite(at)&&at<=now&&now-at<=48*3600000&&at>=Date.parse(baselineDate+'T00:00:00Z')?views:null;
 const count=k=>Number.isSafeInteger(stats?.[k])&&stats[k]>=0?stats[k]:null;
 const published=count('catalogPublicShorts28d'),fresh=count('freshViewSamples'),known=count('publicShorts'),ambiguous=count('ambiguousUploads'),ready=count('readyNotPublished'),published7d=count('catalogPublicShorts7d');
 const daily=published===null?null:published/28;
 return {targetLifetimeViews:TARGET,baselineLifetimeViews:BASELINE,baselineDate,
  baselineRemaining:TARGET-BASELINE,currentLifetimeViews:current,
  currentCounterObservedAt:current===null?null:new Date(at).toISOString(),
  measuredCampaignGrowth:current===null?null:current-BASELINE,
  remainingToTarget:current===null?null:Math.max(0,TARGET-current),
  progressPct:current===null?null:Number((current/TARGET*100).toFixed(3)),
  growthAttributionVerified:false,
  dailyShortTarget:DAILY_SHORT_TARGET,catalogPublicShorts28d:published,catalogPublicShorts7d:published7d,
  observedShortsPerDay:daily===null?null:Number(daily.toFixed(3)),
  targetThroughputPct:daily===null?null:Number((daily/DAILY_SHORT_TARGET*100).toFixed(2)),
  publicShorts:known,freshViewSamples:fresh,freshSampleLifetimeViews:count('freshSampleLifetimeViews'),
  staleOrMissingSamples:known===null||fresh===null?null:Math.max(0,known-fresh),
  readyNotPublished:ready,ambiguousUploads:ambiguous,
  nextBottleneck:ambiguous>0?'reconcile_ambiguous_uploads':ready>0?'check_existing_publication_gates':published===null?'production_evidence_missing':daily<DAILY_SHORT_TARGET?'verified_gameplay_and_output_throughput':'measure_retention_and_growth',
  evidenceScope:'owned_public_catalog_join_and_tracked_short_receipts; includes owner-approved evidence Shorts; not a complete channel-wide Shorts inventory; view samples are lifetime counters, not incremental channel growth',
  additionalApiCalls:0,automaticPublication:false};
}
module.exports={summarizeCampaign};
