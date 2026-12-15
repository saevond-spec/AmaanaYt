'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {summarize,compare,createOrbit}=require('../src/orbit-recommendation');
test('separates suggested, homepage/subscription and Shorts traffic',()=>{
 const r=summarize([['RELATED_VIDEO',120],['SUBSCRIBER',80],['SHORTS',200],['YT_SEARCH',50]]);
 assert.equal(r.reportedTrafficViews,450);assert.equal(r.suggested,120);assert.equal(r.homepageAndSubscriptions,80);assert.equal(r.shortsFeed,200);
});
test('does not invent missing traffic or percentages',()=>{
 assert.equal(summarize([]),null);
 const r=compare(summarize([['RELATED_VIDEO',60]]),summarize([['RELATED_VIDEO',0]]));
 assert.equal(r.suggested.relativeChange,null);assert.equal(r.shortsFeed.state,'not_reported');
});
test('rejects invalid or duplicate rows',()=>{
 assert.throws(()=>summarize([['SHORTS',-1]]));assert.throws(()=>summarize([['SHORTS',1],['SHORTS',2]]));
});
test('tracks matched windows and does not claim causation',async()=>{
 let report,calls=0,claimed=false;
 const store={claimOrbitDay:async()=>{if(claimed)return false;claimed=true;return true;},saveOrbitReport:async r=>{report=r;},getOrbitReport:async()=>report};
 const youtube={hasAnalyticsReadAccess:async()=>true,ownedChannel:async()=>{assert.fail('Data API must not be called');},orbitTrafficReport:async(start,end,channel)=>{assert.equal(channel,'UC8C-RJ78JgAYHcNzptz2r7w');calls++;return [['RELATED_VIDEO',120],['SHORTS',200]];}};
 const options={store,youtube,clock:()=>Date.parse('2026-12-15T12:00:00Z'),logger:{}};
 assert.equal((await createOrbit(options).run()).state,'observed');assert.equal(calls,2);assert.equal(report.attributionVerified,false);
 assert.equal((await createOrbit(options).run()).state,'already_checked');assert.equal(calls,2);
});
test('missing permission or rejected channel scope never yields observed metrics',async()=>{
 for(const permitted of [true,false]){
  let report,calls=0;const store={claimOrbitDay:async()=>true,saveOrbitReport:async r=>{report=r;}};
  const youtube={hasAnalyticsReadAccess:async()=>permitted,ownedChannel:async()=>{assert.fail('Data API must not be called');},orbitTrafficReport:async(start,end,channel)=>{calls++;assert.equal(channel,'UC8C-RJ78JgAYHcNzptz2r7w');throw Object.assign(Error('forbidden'),{status:403});}};
  await createOrbit({store,youtube,logger:{}}).run();
  assert.equal(report.state,permitted?'analytics_unavailable':'analytics_authorization_required');
  assert.equal(calls,permitted?2:0);
  assert.equal(report.dataApiCalls,0);
  assert.equal(report.current,undefined);
 }
});


const {playbackSummary,playbackComparison}=require('../src/orbit-recommendation');
test('playback comparison separates Shorts and VOD, withholding weak or missing comparisons',()=>{
 const a=playbackSummary([['SHORTS',200,100,30,45],['VIDEO_ON_DEMAND',50,200,120,30]]);
 const b=playbackSummary([['SHORTS',200,130,39,60],['LIVE_STREAM',100,200,120,20],['VIDEO_ON_DEMAND',100,300,180,40]]);
 const rows=playbackComparison(a,b);
 const shorts=rows.find(r=>r.contentType==='SHORTS');
 assert.equal(shorts.averageViewPercentagePointChange,-15);
 assert.equal(shorts.averageViewDurationSecondsChange,-9);
 assert.equal(shorts.action,'review_opening_and_pacing');
 assert.equal(rows.find(r=>r.contentType==='VIDEO_ON_DEMAND').averageViewPercentagePointChange,null);
 assert.equal(rows.find(r=>r.contentType==='LIVE_STREAM').current,null);
});
test('invalid playback rows cannot become observations',()=>{
 for(const rows of [[['SHORTS',null,1,2,3]],[['SHORTS',1,2,3,'']],[['SHORTS',1,2,3,-1]],[['SHORTS',1,2,3,4],['SHORTS',1,2,3,4]]]){
  assert.throws(()=>playbackSummary(rows));
 }
});
test('Orbit preserves existing traffic when playback API fails and pins all requests to owned channel',async()=>{
 for(const fail of [false,true]){
  let report,calls=0;
  const store={claimOrbitDay:async()=>true,saveOrbitReport:async r=>{report=r;}};
  const youtube={hasAnalyticsReadAccess:async()=>true,orbitTrafficReport:async()=>[['SHORTS',200]],
   orbitPlaybackReport:async(start,end,ch)=>{assert.equal(ch,'UC8C-RJ78JgAYHcNzptz2r7w');calls++;
    if(fail)throw Error('unavailable');return [['SHORTS',200,100,30,60]];}};
  await createOrbit({store,youtube,logger:{}}).run();
  assert.equal(report.state,'observed');assert.equal(calls,2);
  assert.equal(report.playback.state,fail?'analytics_unavailable':'observed');
  assert.equal(report.dataApiCalls,0);assert.equal(report.attributionVerified,false);
 }
});
