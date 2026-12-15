const {test}=require('node:test');
const assert=require('node:assert/strict');
const {instrumentYouTubeDataApi,quotaAdmissionLimit}=require('../src/youtube-quota');
const now=()=>Date.parse('2026-12-16T12:00:00Z');
test('30 percent reserve across all three buckets',()=>{
 for(const [bucket,total] of Object.entries({general:10000,search:100,upload:100})){
  assert.equal(quotaAdmissionLimit(bucket),total*.7);
  assert.equal(quotaAdmissionLimit(bucket,true),total);
 }
});
test('background guard stops at reserve while explicit priority can use it',async()=>{
 let used=6999,calls=0;
 const store={reserveYoutubeQuotaAttempt:async(date,method,bucket,units,limit)=>{
  assert.equal(bucket,'general');if(used+units>limit)return {admitted:false};
  used+=units;return {admitted:true};
 }};
 const make=priority=>instrumentYouTubeDataApi({channels:{list:async()=>{calls++;return 1}}},store,{now,priority});
 await make(false).channels.list();
 await assert.rejects(make(false).channels.list(),{code:'AMAANA_LOCAL_QUOTA_RESERVE'});
 await make(true).channels.list();
 assert.equal(used,7001);assert.equal(calls,2);
});
test('accounting outage fails closed',async()=>{
 let calls=0;const store={reserveYoutubeQuotaAttempt:async()=>{throw Error('storage unavailable')}};
 const c=instrumentYouTubeDataApi({videos:{insert:async()=>{calls++}}},store,{now});
 await assert.rejects(c.videos.insert(),/storage unavailable/);assert.equal(calls,0);
});
test('actual Google pause stops even priority requests',async()=>{
 let calls=0;const store={getYoutubeDataApiQuotaBlock:async()=>({blockedUntil:now()+60000}),reserveYoutubeQuotaAttempt:async()=>{calls++;return {admitted:true}}};
 const c=instrumentYouTubeDataApi({channels:{list:async()=>{calls++}}},store,{now,priority:true});
 await assert.rejects(c.channels.list(),{code:'YOUTUBE_DATA_API_QUOTA_PAUSED'});assert.equal(calls,0);
});
test('search and upload charged independently of general',async()=>{
 const events=[];const store={reserveYoutubeQuotaAttempt:async(...args)=>{events.push(args.slice(1));return {admitted:true}}};
 const c=instrumentYouTubeDataApi({search:{list:async()=>{}},videos:{insert:async()=>{},update:async()=>{}}},store,{now});
 await c.search.list();await c.videos.insert();await c.videos.update();
 assert.deepEqual(events,[['search.list','search',1,70],['videos.insert','upload',1,70],['videos.update','general',50,7000]]);
});

test('playlist background lane preserves remaining general budget and excludes read-only and priority work',()=>{
 const {playlistQuotaLane}=require('../src/youtube-quota');
 const lane=playlistQuotaLane('playlistItems.insert','general',7000);
 assert.equal(lane.maxUnits,1200);assert.equal(lane.globalCutoff,4500);
 assert.equal(lane.methods.length,6);
 for(const method of ['channels.list','playlistItems.list','videos.update','thumbnails.set'])
  assert.equal(playlistQuotaLane(method,'general',7000),null);
 assert.equal(playlistQuotaLane('playlistItems.insert','general',10000),null);
 assert.equal(playlistQuotaLane('playlistItems.insert','search',70),null);
});
test('playlist lane rejection is local and does not block unrelated API calls',async()=>{
 let calls=0;const store={reserveYoutubeQuotaAttempt:async(date,method)=>method==='playlistItems.insert'?{admitted:false,reason:'playlist_lane_reserve'}:{admitted:true}};
 const c=instrumentYouTubeDataApi({playlistItems:{insert:async()=>{throw Error('must not run')}},thumbnails:{set:async()=>{calls++}}},store,{now});
 await assert.rejects(c.playlistItems.insert(),e=>e.code==='AMAANA_LOCAL_QUOTA_RESERVE'&&e.localQuotaLane==='playlist'&&Number.isFinite(e.localQuotaRetryAt)&&!e.youtubeDataApiQuotaBlock);
 await c.thumbnails.set();assert.equal(calls,1);
});
