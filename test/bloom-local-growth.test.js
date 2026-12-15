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
