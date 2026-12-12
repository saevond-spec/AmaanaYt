'use strict';
// Campaign accounting, not a prediction. Baseline is the observed vidIQ
// channel-wide lifetime counter on 2026-12-12, not a sum of cached videos.
const BASELINE=151073,TARGET=1000000,DAILY_SHORT_TARGET=5;
const baselineDate='2026-12-12';
function summarizeCampaign(stats){
 const count=k=>Number.isSafeInteger(stats?.[k])&&stats[k]>=0?stats[k]:null;
 const published=count('catalogPublicShorts28d'),fresh=count('freshViewSamples'),known=count('publicShorts'),ambiguous=count('ambiguousUploads'),ready=count('readyNotPublished'),published7d=count('catalogPublicShorts7d');
 const daily=published===null?null:published/28;
 return {targetLifetimeViews:TARGET,baselineLifetimeViews:BASELINE,baselineDate,
  baselineRemaining:TARGET-BASELINE,currentLifetimeViews:null,measuredCampaignGrowth:null,
  dailyShortTarget:DAILY_SHORT_TARGET,catalogPublicShorts28d:published,catalogPublicShorts7d:published7d,
  observedShortsPerDay:daily===null?null:Number(daily.toFixed(3)),
  targetThroughputPct:daily===null?null:Number((daily/DAILY_SHORT_TARGET*100).toFixed(2)),
  publicShorts:known,freshViewSamples:fresh,freshSampleLifetimeViews:count('freshSampleLifetimeViews'),
  staleOrMissingSamples:known===null||fresh===null?null:Math.max(0,known-fresh),
  readyNotPublished:ready,ambiguousUploads:ambiguous,
  nextBottleneck:ambiguous>0?'reconcile_ambiguous_uploads':ready>0?'check_existing_publication_gates':published===null?'production_evidence_missing':daily<DAILY_SHORT_TARGET?'verified_gameplay_and_output_throughput':'measure_retention_and_growth',
  evidenceScope:'owned_public_catalog_join_and_existing_highlight_receipts; view samples are lifetime counters, not incremental channel growth',
  additionalApiCalls:0,automaticPublication:false};
}
module.exports={summarizeCampaign};
