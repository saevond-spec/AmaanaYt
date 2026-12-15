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
