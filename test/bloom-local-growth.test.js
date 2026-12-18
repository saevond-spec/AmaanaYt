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

test('Bloom uses one durable daily admission and retains audience receipt across hourly runs',async()=>{
 let day,report,audience,calls=0,hour;let now=Date.parse('2026-12-15T10:00:00Z');
 const store={claimBloomHour:async h=>{if(h===hour)return false;hour=h;return true;},
  claimBloomAudienceDay:async d=>{if(d===day)return false;day=d;return true;},
  growthTrackingCoverage:async()=>({freshPublicVideoSamples:0,comparablePublicVideoSamples:0}),
  getSeoSyncState:async()=>({channelId:CHANNEL}),getBloomAudienceReport:async()=>audience,
  saveBloomAudienceReport:async r=>{audience=r;},saveBloomReport:async r=>{report=r;}};
 const youtube={bloomAudienceReport:async()=>{calls++;return {state:'reported',views:200,averageViewPercentage:42,analyticsApiCalls:1};}};
 const options={store,youtube,clock:()=>now,logger:{}};
 await createBloom(options).run();assert.equal(report.analyticsApiCalls,1);assert.equal(report.audience.averageViewPercentage,42);
 now+=3600000;await createBloom(options).run();assert.equal(calls,1);assert.equal(report.analyticsApiCalls,0);assert.equal(report.audience.views,200);
 now+=86400000;await createBloom(options).run();assert.equal(calls,2);
});
test('Bloom refuses audience requests when sync channel is unverified',async()=>{
 const store={claimBloomHour:async()=>true,claimBloomAudienceDay:async()=>assert.fail('must not claim'),getSeoSyncState:async()=>({channelId:'foreign'}),getBloomAudienceReport:async()=>null,
 growthTrackingCoverage:async()=>({freshPublicVideoSamples:0,comparablePublicVideoSamples:0}),saveBloomReport:async r=>assert.equal(r.analyticsApiCalls,0)};
 await createBloom({store,youtube:{bloomAudienceReport:async()=>assert.fail('must not request')},logger:{}}).run();
});
test('official audience report parser rejects empty, malformed and mismatched metrics without fabricating reach',()=>{
 const {audienceQuery,parseAudienceReport}=require('../src/bloom-audience-report');
 const q=audienceQuery(Date.parse('2026-12-15T18:00:00Z'));
 assert.equal(q.ids,'channel=='+CHANNEL);assert.equal(q.startDate,'2026-11-15');assert.equal(q.endDate,'2026-12-12');
 const columnHeaders=q.metrics.split(',').map(name=>({name,columnType:'METRIC'}));
 const data={columnHeaders,rows:[[100,250,150,45.2]]};
 const r=parseAudienceReport(data,q);assert.equal(r.averageViewPercentage,45.2);assert.equal(r.ctr,null);assert.equal(r.retentionCurve,null);
 for(const bad of [{...data,rows:[]},{...data,rows:[[0,0,0,0]]},{...data,rows:[[100,250,150,NaN]]},{...data,columnHeaders:columnHeaders.slice().reverse()}])assert.equal(parseAudienceReport(bad,q),null);
});


const {growthTargetScenarios}=require('../src/bloom-local-growth');
test('million-view scenarios use only observed channel counters and distinguish assumptions from forecasts',()=>{
 const now=Date.parse('2026-12-15T18:00:00Z');
 const growth={channel:{reportedLifetimeViews:'150000',observedAt:new Date(now).toISOString(),netCounterChange:100,elapsedHours:24}};
 const r=growthTargetScenarios(growth,now);
 assert.equal(r.state,'conditional_pace_available');
 assert.equal(r.remainingViews,850000);
 assert.equal(r.observedAverageNetViewsPerDay,100);
 assert.deepEqual(r.scenarios.map(x=>x.daysToTarget),[17000,8500,4250]);
 assert.deepEqual(r.requiredNetViewsPerDay.map(x=>x.viewsPerDay),[28334,9445,2329]);
 assert.equal(r.forecastValidated,false);assert.equal(r.automaticEdits,false);
});
test('growth scenarios refuse stale, future, missing, negative and implausible evidence',()=>{
 const now=Date.parse('2026-12-15T18:00:00Z');
 const baseline={reportedLifetimeViews:'150000',observedAt:new Date(now).toISOString(),netCounterChange:100,elapsedHours:24};
 for(const change of [null,0,-5,150001,1.5]){
  const r=growthTargetScenarios({channel:{...baseline,netCounterChange:change}},now);
  assert.equal(r.scenarios.length,0);
  assert.equal(r.state,'insufficient_positive_counter_evidence');
 }
 for(const age of [-1,49*3600000]){
  const r=growthTargetScenarios({channel:{...baseline,observedAt:new Date(now-age).toISOString()}},now);
  assert.equal(r.state,'missing_fresh_baseline');assert.equal(r.remainingViews,null);
 }
 assert.equal(growthTargetScenarios({channel:{...baseline,reportedLifetimeViews:'1000001'}},now).state,'target_already_observed');
 assert.equal(growthTargetScenarios({},now).scenarios.length,0);
});
test('Bloom records target scenarios without additional provider calls',async()=>{
 let report;const now=Date.parse('2026-12-15T18:00:00Z');
 const store={claimBloomHour:async()=>true,growthTrackingCoverage:async()=>({channel:{reportedLifetimeViews:'150000',
 observedAt:new Date(now).toISOString(),netCounterChange:200,elapsedHours:48}}),saveBloomReport:async r=>{report=r;}};
 await createBloom({store,clock:()=>now,logger:{}}).run();
 assert.equal(report.targetScenarios.observedAverageNetViewsPerDay,100);
 assert.equal(report.dataApiCalls+report.analyticsApiCalls,0);
 assert.equal(report.targetScenarios.forecastValidated,false);
});

test('hourly evidence gap is independent of strong daily coverage',()=>{
 const r=growthReviewPlan({freshPublicVideoSamples:42,comparablePublicVideoSamples:42,shortWindowComparableVideos:0});
 assert.equal(r.hourlyCoverage,0);assert.equal(r.hourlyState,'insufficient_hourly_samples');
 assert.ok(r.actions.includes('collect_distinct_recent_hourly_observations'));
});
test('retention parser finds bounded organic replay leads but never claims exact timestamps',()=>{
 const {retentionQuery,parseRetentionReport}=require('../src/bloom-audience-report');
 const q=retentionQuery(Date.parse('2026-12-18T18:00:00Z'),'abcdefghijk');
 assert.equal(q.ids,'channel=='+CHANNEL);assert.equal(q.filters,'video==abcdefghijk;audienceType==ORGANIC');
 const columnHeaders=['elapsedVideoTimeRatio','audienceWatchRatio','relativeRetentionPerformance'].map((name,i)=>({name,columnType:i?'METRIC':'DIMENSION'}));
 const rows=Array.from({length:100},(_,i)=>[(i+1)/100,i===30?1.3:.8,.7]);
 const r=parseRetentionReport({columnHeaders,rows},q);
 assert.equal(r.reviewLeads.length,1);assert.equal(r.reviewLeads[0].startRatio,.3);assert.equal(r.reviewLeads[0].endRatio,.31);
 assert.equal(r.timestampVerified,false);assert.equal(r.viralProbability,null);assert.equal(r.automaticPublication,false);
 assert.equal(parseRetentionReport({columnHeaders,rows:rows.slice(1)},q),null);
 assert.equal(parseRetentionReport({columnHeaders,rows}, {...q,ids:'channel==foreign'}),null);
 assert.equal(parseRetentionReport({columnHeaders,rows:rows.map((r,i)=>i===30?[.31,NaN,.7]:r)},q),null);
 assert.equal(parseRetentionReport({columnHeaders,rows:rows.map(r=>[r[0],.8,.7])},q).reviewLeads.length,0);
});
test('Bloom passes only a ranked candidate to daily audience report and counts both calls',async()=>{
 let report,audience,calls=0;
 const store={claimBloomHour:async()=>true,claimBloomAudienceDay:async()=>true,getSeoSyncState:async()=>({channelId:CHANNEL}),
 getBloomAudienceReport:async()=>null,saveBloomAudienceReport:async r=>{audience=r;},saveBloomReport:async r=>{report=r;},
 growthTrackingCoverage:async()=>({freshPublicVideoSamples:5,comparablePublicVideoSamples:5,shortWindowComparableVideos:0,topGrowingVideos:[{videoId:'abcdefghijk',netCounterChange:10,elapsedHours:24}]})};
 const youtube={bloomAudienceReport:async(now,id)=>{calls++;assert.equal(id,'abcdefghijk');return {state:'reported',analyticsApiCalls:2,retentionCurve:{state:'reported',videoId:id,reviewLeads:[{startRatio:.3,endRatio:.31}]}};}};
 await createBloom({store,youtube,logger:{}}).run();assert.equal(calls,1);assert.equal(report.analyticsApiCalls,2);
 assert.equal(report.viralMomentEvidence.retentionReviewLeadCount,1);assert.equal(report.viralMomentEvidence.timestampVerified,false);
 assert.equal(report.viralMomentEvidence.learningValidated,false);assert.equal(report.dataApiCalls,0);assert.equal(audience.retentionCurve.videoId,'abcdefghijk');
});
