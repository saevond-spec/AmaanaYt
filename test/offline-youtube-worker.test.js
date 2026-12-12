'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createOfflineYoutubeWorker,TARGET}=require('../src/offline-youtube-worker');
function fixture({mode='offline',quota=false,paused=false,channelId=TARGET}={}){
 const clock=Date.parse('2026-12-12T03:10:00Z'),calls=[],logs=[];
 const state={lastLiveRunAt:new Date(clock-1000).toISOString(),lastLiveRunResult:{status:mode==='offline'?'not_live':'live',live:mode==='live'}};
 if(mode==='unknown')state.lastLiveRunError='network';
 const worker=createOfflineYoutubeWorker({env:{AMAANA_OFFLINE_YOUTUBE_WORKER:'true'},now:()=>clock,liveStatus:()=>state,logger:{info:x=>logs.push(JSON.parse(x))},
 store:{getSeoSyncState:async()=>({channelId,enabled:!paused,completed:true}),seoQueueEligibility:async()=>({total:12,runnableNow:7,retryDeferred:3,generating:1,excluded:1}),
 seoCounts:async()=>({appliedTotal:42}),listLocalSeoPreflightCandidates:async()=>[{source:{channelId:TARGET,privacyStatus:'public',title:'Gameplay',description:'',durationSeconds:30,tags:[]},context:{},videoId:'owned',fingerprint:'x'},{source:{channelId:'foreign',privacyStatus:'public'},videoId:'foreign'}],
 saveLocalSeoPreflight:async(c)=>{calls.push('local:'+c.videoId);return true;}},
 youtube:{isConnected:async()=>true},seo:{scheduleOfflineBacklog:()=>{calls.push('seo');return true;}},
 monetization:{inventoryStatus:async()=>({totalDiscovered:20,monetized:3,eligibleOff:1,unverified:16,inventoryComplete:false}),status:()=>({enabled:true,authorizationBlocked:false}),schedule:()=>calls.push('monetization')},
 channelTags:{enabled:true,schedule:()=>calls.push('tags')},quotaBlock:async()=>quota?{blockedUntil:clock+60000,reason:'daily quota'}:null});
 return {worker,calls,logs};
}
test('offline queue performs local preparation during API quota exhaustion and dispatches no API worker',async()=>{
 const {worker,calls}=fixture({quota:true});const r=await worker.run();
 assert.equal(r.mode,'offline_local_only_quota');assert.equal(r.localSaved,1);assert.deepEqual(calls,['local:owned']);assert.equal(r.queue.seoPending,12);assert.equal(r.queue.seoRunnable,7);assert.equal(r.directYouTubeApiCalls,0);
});
test('offline queue wakes existing schedulers with clear quota and does not repeat within interval',async()=>{
 const {worker,calls}=fixture();const r=await worker.run();assert.equal(r.mode,'offline_queue_checked');assert.deepEqual(calls,['local:owned','seo','monetization','tags']);await worker.run();assert.equal(calls.length,4);
});
test('live, stale/failed stream state and foreign channels fail closed',async()=>{
 for(const opts of [{mode:'live'},{mode:'unknown'},{channelId:'wrong'}]){const {worker,calls}=fixture(opts);await worker.run();assert.deepEqual(calls,[]);}
});
test('owner SEO pause is respected',async()=>{
 const {worker,calls}=fixture({paused:true});await worker.run();assert.deepEqual(calls,['monetization','tags']);
});
