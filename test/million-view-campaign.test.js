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

test('fresh owned channel counter reconciles baseline without attribution or extra calls',()=>{
 const now=Date.parse('2026-12-14T13:30:00Z');
 const x=summarizeCampaign({channelCounter:{views:'151100',observedAt:'2026-12-14T10:47:40Z'}},now);
 assert.equal(x.currentLifetimeViews,151100);
 assert.equal(x.measuredCampaignGrowth,27);
 assert.equal(x.remainingToTarget,848900);
 assert.equal(x.progressPct,15.11);
 assert.equal(x.growthAttributionVerified,false);
 assert.equal(x.additionalApiCalls,0);
 for(const sample of [{views:'151100',observedAt:'2026-12-11T10:00:00Z'},{views:'151100',observedAt:'2026-12-15T00:00:00Z'},{views:'bad',observedAt:'2026-12-14T10:00:00Z'}]){
  assert.equal(summarizeCampaign({channelCounter:sample},now).currentLifetimeViews,null);
 }
});

test('campaign labels tracked Shorts separately from full channel inventory',()=>{
 const report=summarizeCampaign({catalogPublicShorts28d:1,publicShorts:1});
 assert.equal(report.catalogPublicShorts28d,1);
 assert.match(report.evidenceScope,/owner-approved evidence Shorts/);
 assert.match(report.evidenceScope,/not a complete channel-wide Shorts inventory/);
 assert.equal(report.automaticPublication,false);
});
test('both read-only receipt queries include approved evidence and uncertain preview uploads',()=>{
 const sql=require('node:fs').readFileSync(require.resolve('../src/store'),'utf8');
 for(const name of ['auditAmbiguousUploadCandidates','millionViewCampaignCoverage']){
  const start=sql.indexOf('async function '+name+'('),end=sql.indexOf('\nasync function ',start+1);
  assert.ok(start>=0&&end>start);
  const query=sql.slice(start,end);
  assert.match(query,/'owner_approved_evidence_short'/);
  assert.match(query,/'preview_upload_uncertain'/);
  assert.match(query,/NULLIF\(payload->>'youtubeVideoId',''\) IS NULL/);
  assert.match(query,/excluded_by_owner/);
 }
});
