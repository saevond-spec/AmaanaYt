'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createBloom}=require('../src/bloom-local-growth');
const {CHANNEL}=require('../src/channel-growth-tracking');
test('cached growth analysis runs with no YouTube or Analytics client and deduplicates restarts',async()=>{
 let report,reads=0,hour;
 const clock=()=>Date.parse('2026-12-15T09:00:00Z');
 const store={claimBloomHour:async h=>{if(hour===h)return false;hour=h;return true;},
 growthTrackingCoverage:async ch=>{assert.equal(ch,CHANNEL);reads++;return {channel:null,freshPublicVideoSamples:2,comparablePublicVideoSamples:1,topGrowingVideos:[]};},
 saveBloomReport:async r=>{report=r;},getBloomReport:async()=>report};
 const a=createBloom({store,clock,logger:{}});assert.equal((await a.run()).state,'cached_evidence_observed');
 assert.equal((await a.status()).dataApiCalls,0);assert.equal(report.analyticsApiCalls,0);assert.equal(report.automaticPublication,false);
 assert.equal((await createBloom({store,clock,logger:{}}).run()).state,'already_checked');assert.equal(reads,1);
});
test('missing fresh evidence is not represented as zero growth',async()=>{
 let report;const store={claimBloomHour:async()=>true,growthTrackingCoverage:async()=>({channel:null,freshPublicVideoSamples:0,comparablePublicVideoSamples:0,matchedSampleNetChangePerDay:null}),saveBloomReport:async r=>{report=r;}};
 assert.equal((await createBloom({store,logger:{}}).run()).state,'no_fresh_cached_evidence');assert.equal(report.growth.matchedSampleNetChangePerDay,null);
});
test('busy database defers analysis without consuming admission',async()=>{
 const store={pool:{totalCount:3,idleCount:0,waitingCount:1},claimBloomHour:async()=>assert.fail('must defer')};
 assert.equal((await createBloom({store,logger:{}}).run()).state,'storage_busy');
});


const {growthReviewPlan}=require('../src/bloom-local-growth');
test('growth coaching ranks only positive measured owned-video counter changes',()=>{
 const growth={freshPublicVideoSamples:20,comparablePublicVideoSamples:10,negativeCounterChanges:1,topGrowingVideos:[
 {videoId:'abcdefghijk',netCounterChange:20,elapsedHours:40},
 {videoId:'bcdefghijkl',netCounterChange:30,elapsedHours:24},
 {videoId:'cdefghijklm',netCounterChange:2,elapsedHours:24},
 {videoId:'defghijklmn',netCounterChange:200,elapsedHours:2},
 {videoId:'bcdefghijkl',netCounterChange:30,elapsedHours:24}
 ]};
 const r=growthReviewPlan(growth);
 assert.equal(r.coverage,0.5);
 assert.deepEqual(r.candidates.map(x=>x.videoId),['bcdefghijkl','abcdefghijk']);
 assert.equal(r.candidates[0].averageNetViewsPerHour,1.25);
 assert.equal(r.automaticEdits,false);assert.equal(r.attributionVerified,false);
 assert.ok(r.actions.includes('obtain_authorized_retention'));
 assert.ok(r.actions.includes('review_counter_corrections_before_attributing_growth'));
});
test('growth coaching refuses low sample support and impossible coverage across 1000 scenarios',()=>{
 for(let i=0;i<1000;i++){
  const r=growthReviewPlan({freshPublicVideoSamples:i%2?1:20,comparablePublicVideoSamples:i%2?100:2,
   topGrowingVideos:[{videoId:'abcdefghijk',netCounterChange:10000,elapsedHours:24}]});
  assert.equal(r.candidates.length,0);
  assert.equal(r.state,'insufficient_positive_evidence');
  assert.ok(r.actions.includes('collect_more_comparable_owned_video_samples'));
 }
});
test('Bloom persists a review-only coaching plan without additional API requests',async()=>{
 let report;
 const store={claimBloomHour:async()=>true,growthTrackingCoverage:async()=>({
  freshPublicVideoSamples:5,comparablePublicVideoSamples:4,topGrowingVideos:[
  {videoId:'abcdefghijk',netCounterChange:10,elapsedHours:24}]
 }),saveBloomReport:async r=>{report=r;}};
 await createBloom({store,logger:{}}).run();
 assert.equal(report.reviewPlan.candidates.length,1);
 assert.equal(report.reviewPlan.candidates[0].mode,'review_only');
 assert.equal(report.dataApiCalls+report.analyticsApiCalls,0);
 assert.equal(report.automaticPublication,false);
});
