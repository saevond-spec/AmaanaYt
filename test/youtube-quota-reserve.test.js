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

test('each worker has 30 percent daily limits in every bucket',()=>{
 const {botQuotaLimit}=require('../src/youtube-quota');
 assert.deepEqual(['general','search','upload'].map(botQuotaLimit),[3000,30,30]);
});
test('parallel worker scopes are isolated and denied worker does not block siblings',async()=>{
 const {scopedYouTubeClient}=require('../src/youtube-quota');
 const usage=new Map([['seo',2999],['grove',0]]),events=[];
 const store={reserveYoutubeQuotaAttempt:async(date,method,bucket,units,limit,bot)=>{
  assert.equal(limit,7000);
  const used=usage.get(bot)||0;
  if(used+units>3000)return {admitted:false,reason:'bot_lane_reserve'};
  usage.set(bot,used+units);events.push(bot);return {admitted:true};
 }};
 const raw=instrumentYouTubeDataApi({channels:{list:async()=>1}},store,{now});
 const shared={read:async()=>{await Promise.resolve();return raw.channels.list();}};
 const seo=scopedYouTubeClient(shared,'seo'),grove=scopedYouTubeClient(shared,'grove');
 await Promise.all([seo.read(),grove.read()]);
 await assert.rejects(seo.read(),e=>e.code==='AMAANA_LOCAL_QUOTA_RESERVE'&&e.localQuotaLane==='bot'&&e.localQuotaBot==='seo'&&!e.youtubeDataApiQuotaBlock);
 await grove.read();
 assert.equal(usage.get('seo'),3000);assert.equal(usage.get('grove'),2);
 assert.deepEqual(events.sort(),['grove','grove','seo']);
 assert.throws(()=>scopedYouTubeClient(shared,'unknown'),/Invalid YouTube quota worker scope/);
});
test('durable worker and global accounting use one transaction and separate key prefixes',()=>{
 const source=require('node:fs').readFileSync(require.resolve('../src/store'),'utf8');
 const code=source.slice(source.indexOf('async function reserveYoutubeQuotaAttempt('),source.indexOf('async function youtubeQuotaAttemptSummary('));
 assert.match(code,/pg_advisory_xact_lock/);
 assert.match(code,/youtube_bot_quota:/);
 assert.match(code,/youtube_quota_attempt:/);
 assert.match(code,/botUsed\+units>botLimit/);
 assert.ok(code.indexOf("if(used+units>limit)")<code.indexOf("INSERT INTO amaana_state"));
 assert.match(code,/bot='unattributed'/);
});

test('bot denial cache avoids repeated admission reads while cheaper calls and sibling bots remain eligible',async()=>{
 const {scopedYouTubeClient}=require('../src/youtube-quota');
 let time=Date.parse('2026-12-16T07:55:00Z'),admissions=0;
 const used=new Map();
 const store={reserveYoutubeQuotaAttempt:async(date,method,bucket,units,limit,bot)=>{
  admissions++;const key=date+':'+bot;const before=used.get(key)??(bot==='seo'&&date==='2026-12-15'?2998:0);
  if(before+units>3000)return {admitted:false,reason:'bot_lane_reserve'};
  used.set(key,before+units);return {admitted:true};
 }};
 const c=instrumentYouTubeDataApi({videos:{update:async()=>1},channels:{list:async()=>1}},store,{now:()=>time});
 const raw={heavy:()=>c.videos.update(),light:()=>c.channels.list()};
 const seo=scopedYouTubeClient(raw,'seo'),grove=scopedYouTubeClient(raw,'grove');
 await assert.rejects(seo.heavy(),{localQuotaLane:'bot'});
 await assert.rejects(seo.heavy(),{localQuotaLane:'bot'});assert.equal(admissions,1);
 await seo.light();await seo.light();await grove.heavy();assert.equal(admissions,4);
 await assert.rejects(seo.light(),{localQuotaLane:'bot'});
 await assert.rejects(seo.light(),{localQuotaLane:'bot'});assert.equal(admissions,5);
 time+=300000;await seo.heavy();assert.equal(admissions,6);
});
