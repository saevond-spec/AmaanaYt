'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {summarizeCampaign}=require('../src/million-view-campaign');
test('actual catalog output determines throughput, never invents growth from samples',()=>{
 const x=summarizeCampaign({catalogPublicShorts28d:56,catalogPublicShorts7d:14,publicShorts:70,freshViewSamples:20,freshSampleLifetimeViews:50000,readyNotPublished:0,ambiguousUploads:0});
 assert.equal(x.baselineRemaining,848927);
 assert.equal(x.observedShortsPerDay,2);
 assert.equal(x.targetThroughputPct,40);
 assert.equal(x.staleOrMissingSamples,50);
 assert.equal(x.measuredCampaignGrowth,null);
 assert.equal(x.currentLifetimeViews,null);
 assert.equal(x.nextBottleneck,'verified_gameplay_and_output_throughput');
});
test('missing evidence remains unknown; genuine zero is distinct',()=>{
 assert.equal(summarizeCampaign({}).observedShortsPerDay,null);
 assert.equal(summarizeCampaign({}).nextBottleneck,'production_evidence_missing');
 assert.equal(summarizeCampaign({catalogPublicShorts28d:0}).observedShortsPerDay,0);
 assert.equal(summarizeCampaign({catalogPublicShorts28d:-1}).observedShortsPerDay,null);
});
test('ambiguous uploads take precedence over expansion; ready outputs retain gates',()=>{
 assert.equal(summarizeCampaign({catalogPublicShorts28d:140,ambiguousUploads:1,readyNotPublished:3}).nextBottleneck,'reconcile_ambiguous_uploads');
 assert.equal(summarizeCampaign({catalogPublicShorts28d:140,readyNotPublished:3}).nextBottleneck,'check_existing_publication_gates');
 const x=summarizeCampaign({catalogPublicShorts28d:140,readyNotPublished:0,ambiguousUploads:0});
 assert.equal(x.nextBottleneck,'measure_retention_and_growth');
 assert.equal(x.additionalApiCalls,0);
 assert.equal(x.automaticPublication,false);
});
