'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createOfflineYoutubeWorker,TARGET}=require('../src/offline-youtube-worker');
function fixture({mode='offline',quota=false,quotaReadFails=false,inventoryReadFails=false,paused=false,channelId=TARGET,quotaSummary}={}){
 const clock=Date.parse('2026-12-12T03:10:00Z'),calls=[],logs=[];
 const state={lastLiveRunAt:new Date(clock-1000).toISOString(),lastLiveRunResult:{status:mode==='offline'?'not_live':'live',live:mode==='live'}};
 if(mode==='unknown')state.lastLiveRunError='network';
 const worker=createOfflineYoutubeWorker({env:{AMAANA_OFFLINE_YOUTUBE_WORKER:'true'},now:()=>clock,liveStatus:()=>state,logger:{info:x=>logs.push(JSON.parse(x))},
 store:{...(quotaSummary===undefined?{}:{youtubeQuotaAttemptSummary:async()=>quotaSummary}),getSeoSyncState:async()=>({channelId,enabled:!paused,completed:true}),seoQueueEligibility:async()=>({total:12,runnableNow:7,retryDeferred:3,generating:1,excluded:1}),
 seoCounts:async()=>({appliedTotal:42}),offlineYoutubeProgress:async()=>({prepared:calls.filter(x=>x.startsWith('local:')).length,draftsReady:0,noChange:0,held:calls.filter(x=>x.startsWith('local:')).length}),listOfflineYoutubeCandidates:async()=>[{source:{channelId:TARGET,privacyStatus:'public',title:'Gameplay',description:'',durationSeconds:30,tags:[]},context:{},videoId:'owned',fingerprint:'x'},{source:{channelId:'foreign',privacyStatus:'public'},videoId:'foreign'}],
 saveOfflineYoutubePreparation:async(c)=>{calls.push('local:'+c.videoId);return true;}},
 youtube:{isConnected:async()=>true},seo:{scheduleOfflineBacklog:()=>{calls.push('seo');return true;}},
 monetization:{inventoryStatus:async()=>{if(inventoryReadFails)throw Error('inventory unavailable');return {totalDiscovered:20,monetized:3,eligibleOff:1,unverified:16,inventoryComplete:false};},status:()=>({enabled:true,authorizationBlocked:false}),schedule:()=>calls.push('monetization')},
 channelTags:{enabled:true,schedule:()=>calls.push('tags')},quotaBlock:async()=>{if(quotaReadFails)throw Error('quota ledger unavailable');return quota?{blockedUntil:clock+60000,reason:'daily quota'}:null;}});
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

test('1000-video simulation survives restart, quota block, quota ledger outage, live interruption and cap',async()=>{
 let clock=Date.parse('2026-12-12T03:10:00Z'),live=false,receipts=new Set(),writes=0,dispatches=0,cycles=0;
 const candidates=Array.from({length:1200},(_,i)=>({videoId:'fixture-'+i,fingerprint:'f'+i,source:{channelId:TARGET,privacyStatus:'public',title:'Gameplay '+i,description:'',tags:[],durationSeconds:30},context:{}}));
 const store={getSeoSyncState:async()=>({channelId:TARGET,enabled:true,completed:true}),seoQueueEligibility:async()=>({total:1200,runnableNow:1200}),seoCounts:async()=>({appliedTotal:0}),
 offlineYoutubeProgress:async()=>({prepared:receipts.size,draftsReady:0,noChange:0,held:receipts.size}),
 listOfflineYoutubeCandidates:async(_c,_v,limit)=>candidates.filter(c=>!receipts.has(c.videoId)).slice(0,limit),
 saveOfflineYoutubePreparation:async(c)=>{if(receipts.has(c.videoId)||receipts.size>=1000)return false;receipts.add(c.videoId);writes++;return true;}};
 const make=()=>createOfflineYoutubeWorker({store,env:{AMAANA_OFFLINE_YOUTUBE_WORKER:'true'},now:()=>clock,
 liveStatus:()=>({lastLiveRunAt:new Date(clock-1000).toISOString(),lastLiveRunResult:{status:live?'live':'not_live',live}}),
 youtube:{isConnected:async()=>true},seo:{scheduleOfflineBacklog:()=>{dispatches++;return true;}},
 monetization:{inventoryStatus:async()=>null,status:()=>({enabled:true}),schedule:()=>dispatches++},channelTags:{enabled:true,schedule:()=>dispatches++},
 quotaBlock:async()=>{if(cycles%2===1)throw Error('simulated quota ledger outage');return {blockedUntil:clock+3600000,reason:'daily quota'};},logger:{info:()=>{}}});
 let w=make();
 for(let i=0;i<10;i++){if(i===5)w=make();if(i===2){live=true;await w.run();assert.equal(receipts.size,200);clock+=300000;live=false;}
 const r=await w.run();cycles++;assert.equal(r.campaign.prepared,(i+1)*100);clock+=300000;}
 const r=await make().run();assert.equal(r.campaign.remaining,0);assert.equal(writes,1000);assert.equal(receipts.size,1000);assert.equal(dispatches,0);assert.equal(cycles,10);
});

test('first-pass recovery creates a narrow draft and counts it only once',async()=>{
 const clock=Date.parse('2026-12-12T03:10:00Z');let saved=0,ready=0;
 const source={channelId:TARGET,privacyStatus:'public',title:'Fortnite Battle Royale Ranked Match',description:'',tags:['Fortnite']};
 const w=createOfflineYoutubeWorker({env:{AMAANA_OFFLINE_YOUTUBE_WORKER:'true'},now:()=>clock,
 liveStatus:()=>({lastLiveRunAt:new Date(clock-1000).toISOString(),lastLiveRunResult:{status:'not_live',live:false}}),
 store:{getSeoSyncState:async()=>({channelId:TARGET,enabled:true}),seoQueueEligibility:async()=>({total:1}),seoCounts:async()=>({}),
 offlineYoutubeProgress:async()=>({prepared:saved,draftsReady:ready,noChange:0,held:0}),
 listOfflineYoutubeCandidates:async()=>[{videoId:'owned',fingerprint:'f',source,analysis:{schemaVersion:1,primaryKeyword:'Fortnite Battle Royale'}}],
 saveOfflineYoutubePreparation:async(_item,result)=>{assert.equal(result.localDraft.state,'draft_ready');assert.equal(result.localDraft.automaticPublication,false);assert.ok(result.localDraft.proposal.tags.includes('Fortnite Battle Royale'));saved++;ready++;return true;}},
 youtube:{isConnected:async()=>true},seo:{},monetization:{inventoryStatus:async()=>null},channelTags:{},quotaBlock:async()=>({blockedUntil:clock+1000}),logger:{info:()=>{}}});
 const r=await w.run();assert.equal(r.inlineRecovered,1);assert.equal(r.inlineCachedTerms,1);assert.equal(r.campaign.prepared,1);assert.equal(r.campaign.draftsReady,1);
});

test('full 1000-video actionable simulation completes 1000 verified local drafts, zero duplicate receipts, no API dispatch',async()=>{
 let clock=Date.parse('2026-12-12T03:10:00Z'),live=false,writes=0,dispatches=0;
 const receipts=new Map(),candidates=Array.from({length:1100},(_,i)=>({videoId:'actionable-'+i,fingerprint:'fixture-'+i,source:{
 channelId:TARGET,privacyStatus:'public',title:'Fortnite Battle Royale Ranked Match '+i,description:'',tags:['Fortnite','Fortnite'],durationSeconds:30},context:{},
 analysis:{schemaVersion:1,primaryKeyword:'Fortnite Battle Royale',keywords:['Unsupported invented event']}}));
 const store={getSeoSyncState:async()=>({channelId:TARGET,enabled:true,completed:true}),
 seoQueueEligibility:async()=>({total:1100,runnableNow:1100}),seoCounts:async()=>({appliedTotal:0}),
 offlineYoutubeProgress:async()=>({prepared:receipts.size,draftsReady:[...receipts.values()].filter(r=>r.state==='draft_ready').length,noChange:0,held:[...receipts.values()].filter(r=>r.state!=='draft_ready').length}),
 listOfflineYoutubeCandidates:async(_c,_v,limit)=>candidates.filter(c=>!receipts.has(c.videoId)).slice(0,limit),
 saveOfflineYoutubePreparation:async(c,result)=>{
  assert.ok(!receipts.has(c.videoId),'duplicate receipt');assert.ok(receipts.size<1000);
  assert.equal(result.localDraft.state,'draft_ready');
  assert.equal(result.localDraft.automaticPublication,false);
  assert.equal(result.localDraft.proposal.title,c.source.title);
  assert.equal(result.localDraft.proposal.description,c.source.description);
  assert.deepEqual(result.localDraft.proposal.tags,['Fortnite','@saevond','Fortnite Battle Royale']);
  receipts.set(c.videoId,result.localDraft);writes++;return true;
 }};
 const make=()=>createOfflineYoutubeWorker({store,env:{AMAANA_OFFLINE_YOUTUBE_WORKER:'true'},now:()=>clock,
 liveStatus:()=>({lastLiveRunAt:new Date(clock-1000).toISOString(),lastLiveRunResult:{status:live?'live':'not_live',live}}),
 youtube:{isConnected:async()=>true},seo:{scheduleOfflineBacklog:()=>{dispatches++;return true;}},
 monetization:{inventoryStatus:async()=>null,status:()=>({enabled:true}),schedule:()=>dispatches++},
 channelTags:{enabled:true,schedule:()=>dispatches++},quotaBlock:async()=>({blockedUntil:clock+3600000,reason:'daily quota'}),logger:{info:()=>{}}});
 let worker=make();
 for(let i=0;i<10;i++){
  if(i===4){live=true;await worker.run();assert.equal(receipts.size,400);clock+=300000;live=false;worker=make();}
  const r=await worker.run();
  assert.equal(r.localSaved,100);assert.equal(r.inlineRecovered,100);
  assert.equal(r.campaign.prepared,(i+1)*100);assert.equal(r.campaign.draftsReady,(i+1)*100);
  assert.equal(r.campaign.held,0);assert.equal(r.directYouTubeApiCalls,0);
  clock+=300000;
 }
 const r=await make().run();assert.equal(r.campaign.remaining,0);assert.equal(writes,1000);assert.equal(receipts.size,1000);assert.equal(dispatches,0);
});

test('channel-wide mode extends beyond milestone but only processes discovered owned public work',async()=>{
 const clock=Date.parse('2026-12-12T03:10:00Z');let count=1000,requested=0,writes=0;
 const source={channelId:TARGET,privacyStatus:'public',title:'Fortnite Battle Royale Ranked Match',description:'',tags:['Fortnite']};
 const store={getSeoSyncState:async()=>({channelId:TARGET,enabled:true,completed:false}),seoQueueEligibility:async()=>({total:5}),seoCounts:async()=>({}),
 offlineYoutubeProgress:async()=>({prepared:count,draftsReady:count,noChange:0,held:0}),
 listOfflineYoutubeCandidates:async(_c,_v,limit,wide)=>{assert.equal(wide,true);requested=limit;return [{source,videoId:'owned',fingerprint:'f'},{source:{...source,channelId:'foreign'},videoId:'other'},{source:{...source,privacyStatus:'private'},videoId:'private'}];},
 saveOfflineYoutubePreparation:async(_c,_r,channel,wide)=>{assert.equal(channel,TARGET);assert.equal(wide,true);writes++;count++;return true;},
 offlineChannelCoverage:async(channel)=>{assert.equal(channel,TARGET);return {databaseProvider:'neon',publicCatalog:1400,currentReceipts:count,unpreparedPublicQueue:399};}};
 const w=createOfflineYoutubeWorker({store,env:{AMAANA_OFFLINE_YOUTUBE_WORKER:'true',AMAANA_CHANNEL_WIDE_COVERAGE:'true'},now:()=>clock,
 liveStatus:()=>({lastLiveRunAt:new Date(clock-1000).toISOString(),lastLiveRunResult:{status:'not_live',live:false}}),
 youtube:{isConnected:async()=>true},seo:{},monetization:{inventoryStatus:async()=>null},channelTags:{},quotaBlock:async()=>({blockedUntil:clock+1000}),logger:{info:()=>{}}});
 const r=await w.run();assert.equal(requested,100);assert.equal(writes,1);assert.equal(r.campaign.prepared,1001);assert.equal(r.campaign.remaining,0);
 assert.equal(r.channelCoverage.currentReceipts,1001);assert.equal(r.channelCoverage.catalogScanComplete,false);assert.equal(r.directYouTubeApiCalls,0);
});

test('public bulk queue confirms only persisted IDs, skips foreign and private work',async()=>{
 const clock=Date.parse('2026-12-12T03:10:00Z');const receipts=new Set();let calls=0;
 const source={channelId:TARGET,privacyStatus:'public',title:'Fortnite Battle Royale Ranked Match',description:'',tags:['Fortnite']};
 const candidates=Array.from({length:100},(_,i)=>({videoId:'owned-'+i,fingerprint:'f'+i,source,context:{}}));
 candidates[0]={...candidates[0],source:{...source,channelId:'foreign'}};
 candidates[1]={...candidates[1],source:{...source,privacyStatus:'private'}};
 const store={getSeoSyncState:async()=>({channelId:TARGET,enabled:true,completed:false}),seoQueueEligibility:async()=>({total:100}),seoCounts:async()=>({}),
 offlineYoutubeProgress:async()=>({prepared:receipts.size,draftsReady:receipts.size,noChange:0,held:0}),
 listOfflineYoutubeCandidates:async()=>candidates,
 saveOfflinePublicBatch:async(batch,channel)=>{assert.equal(channel,TARGET);assert.ok(batch.length<=25);calls++;const result=[];for(const {item,result:prepared} of batch){assert.equal(item.source.channelId,TARGET);assert.equal(item.source.privacyStatus,'public');assert.equal(prepared.localDraft.state,'draft_ready');if(item.videoId==='owned-2')continue;assert.ok(!receipts.has(item.videoId));receipts.add(item.videoId);result.push(item.videoId);}return result;},
 saveOfflineYoutubePreparation:async()=>{throw Error('unexpected single write');}};
 const w=createOfflineYoutubeWorker({store,env:{AMAANA_OFFLINE_YOUTUBE_WORKER:'true',AMAANA_CHANNEL_WIDE_COVERAGE:'true'},now:()=>clock,
 liveStatus:()=>({lastLiveRunAt:new Date(clock-1000).toISOString(),lastLiveRunResult:{status:'not_live',live:false}}),
 youtube:{isConnected:async()=>true},seo:{},monetization:{inventoryStatus:async()=>null},channelTags:{},quotaBlock:async()=>({blockedUntil:clock+1000}),logger:{info:()=>{}}});
 const r=await w.run();assert.equal(calls,4);assert.equal(r.bulkTransactions,4);assert.equal(r.localInspected,98);assert.equal(r.localSaved,97);assert.equal(r.campaign.prepared,97);assert.equal(r.localDraftsReady,97);assert.equal(r.directYouTubeApiCalls,0);
});

test('quota-blocked priority pass reviews 97 held and newest 200 public records before archive',async()=>{
 const clock=Date.parse('2026-12-12T03:10:00Z'),order=[],heldSaved=new Set(),recentSaved=new Set();
 const source={channelId:TARGET,privacyStatus:'public',title:'Fortnite Battle Royale Ranked Match',description:'',tags:['Fortnite']};
 const make=(n,prefix)=>Array.from({length:n},(_,i)=>({videoId:prefix+i,source,context:{}}));
 const held=make(97,'held-'),recent=make(200,'recent-');
 const store={getSeoSyncState:async()=>({channelId:TARGET,enabled:true,completed:false}),seoQueueEligibility:async()=>({total:1000}),seoCounts:async()=>({}),
 offlineYoutubeProgress:async()=>({prepared:600,draftsReady:482+heldSaved.size,noChange:14,held:104-heldSaved.size}),
 listOfflineRecoveryCandidates:async(_c,_v,limit)=>{assert.equal(limit,100);order.push('held');return held;},
 saveOfflineRecoveryBatch:async(batch)=>{assert.ok(batch.length<=25);for(const {item,result} of batch){assert.equal(result.state,'draft_ready');assert.ok(!heldSaved.has(item.videoId));heldSaved.add(item.videoId);}return batch.map(x=>x.item.videoId);},
 listRecentPublicReview:async(_c,limit,allPublic)=>{if(allPublic){assert.equal(limit,500);order.push('all_public');return [];}assert.equal(limit,200);order.push('recent');return recent;},
 saveRecentPublicReview:async(batch)=>{assert.ok(batch.length<=25);for(const {item,result} of batch){assert.equal(result.state,'draft_ready');assert.ok(!recentSaved.has(item.videoId));recentSaved.add(item.videoId);}return batch.map(x=>x.item.videoId);},
 recentPublicReviewProgress:async()=>({discovered:200,reviewed:recentSaved.size,draftsReady:recentSaved.size,noChange:0,held:0}),
 listOfflineYoutubeCandidates:async()=>{order.push('archive');return [];}};
 const w=createOfflineYoutubeWorker({store,env:{AMAANA_OFFLINE_YOUTUBE_WORKER:'true',AMAANA_CHANNEL_WIDE_COVERAGE:'true'},now:()=>clock,
 liveStatus:()=>({lastLiveRunAt:new Date(clock-1000).toISOString(),lastLiveRunResult:{status:'not_live',live:false}}),
 youtube:{isConnected:async()=>true},seo:{},monetization:{inventoryStatus:async()=>null},channelTags:{},quotaBlock:async()=>({blockedUntil:clock+1000}),logger:{info:()=>{}}});
 const r=await w.run();assert.deepEqual(order,['held','recent','all_public','archive']);assert.equal(r.recovery.saved,97);assert.equal(r.recovery.draftsReady,97);assert.equal(r.recentPublic.reviewed,200);assert.equal(r.recentPublic.draftsReady,200);assert.equal(r.mode,'offline_local_only_quota');assert.equal(r.directYouTubeApiCalls,0);
});

test('all-public copy review shares recent receipts, handles 500 more and counts only saved owned public IDs',async()=>{
 const clock=Date.parse('2026-12-12T03:10:00Z'),saved=new Set(),order=[];
 const source={channelId:TARGET,privacyStatus:'public',title:'Fortnite Battle Royale Ranked Match',description:'https://example.com\nIn this Fortnite Battle Royale recording, the ranked match follows the existing team strategy across the island.',tags:['Fortnite']};
 const catalog=Array.from({length:702},(_,i)=>({videoId:'video-'+i,source,context:{}}));
 catalog[700]={...catalog[700],source:{...source,privacyStatus:'private'}};
 catalog[701]={...catalog[701],source:{...source,channelId:'foreign'}};
 const store={getSeoSyncState:async()=>({channelId:TARGET,enabled:true,completed:false}),seoQueueEligibility:async()=>({total:1000}),seoCounts:async()=>({}),
 offlineYoutubeProgress:async()=>({prepared:805,draftsReady:744,noChange:18,held:43}),
 listRecentPublicReview:async(_c,limit,all)=>{order.push(all?'wide':'recent');return (all?catalog:catalog.slice(0,200)).filter(x=>!saved.has(x.videoId)).slice(0,limit);},
 saveRecentPublicReview:async(batch,channel,all)=>{assert.equal(channel,TARGET);assert.ok(batch.length<=25);for(const {item,result} of batch){assert.equal(item.source.channelId,TARGET);assert.equal(item.source.privacyStatus,'public');assert.equal(result.substantive,true);assert.ok(!saved.has(item.videoId));saved.add(item.videoId);}return batch.map(x=>x.item.videoId);},
 recentPublicReviewProgress:async(_c,all)=>({discovered:all?700:200,reviewed:all?saved.size:Math.min(200,saved.size),substantiveDrafts:all?saved.size:Math.min(200,saved.size)}),
 listOfflineYoutubeCandidates:async()=>{order.push('archive');return [];}};
 const w=createOfflineYoutubeWorker({store,env:{AMAANA_OFFLINE_YOUTUBE_WORKER:'true',AMAANA_CHANNEL_WIDE_COVERAGE:'true'},now:()=>clock,
 liveStatus:()=>({lastLiveRunAt:new Date(clock-1000).toISOString(),lastLiveRunResult:{status:'not_live',live:false}}),
 youtube:{isConnected:async()=>true},seo:{},monetization:{inventoryStatus:async()=>null},channelTags:{},quotaBlock:async()=>({blockedUntil:clock+1000}),logger:{info:()=>{}}});
 const r=await w.run();assert.deepEqual(order,['recent','wide','archive']);assert.equal(r.recentPublic.reviewed,200);assert.equal(r.publicCopyCoverage.savedThisCycle,500);assert.equal(r.publicCopyCoverage.reviewed,700);assert.equal(r.directYouTubeApiCalls,0);assert.equal(r.publicCopyCoverage.catalogScanComplete,false);
});

test('full drain reaches 1498 public reviews and 1454 queue receipts in one available cycle; restart and source change reconcile without duplicates',async()=>{
 let clock=Date.parse('2026-12-12T03:10:00Z'),live=false,networkCalls=0,copyWrites=0,receiptWrites=0;
 const copies=new Map(),receipts=new Set();
 const base={channelId:TARGET,privacyStatus:'public',title:'Ranked Gameplay | Fortnite Battle Royale',description:'Fortnite Battle Royale ranked gameplay from the original recording.',tags:['Fortnite Battle Royale']};
 const catalog=Array.from({length:1498},(_,i)=>({videoId:'owned-'+i,source:{...base},context:{},fingerprint:'v1'}));
 const queue=catalog.slice(0,1454);
 const store={getSeoSyncState:async()=>({channelId:TARGET,enabled:true,completed:false}),seoQueueEligibility:async()=>({total:1454}),seoCounts:async()=>({}),
 offlineYoutubeProgress:async()=>({prepared:receipts.size,draftsReady:receipts.size,noChange:0,held:0}),
 listRecentPublicReview:async(_c,limit,all)=> (all?catalog:catalog.slice(0,200)).filter(x=>copies.get(x.videoId)!==x.fingerprint).slice(0,limit),
 saveRecentPublicReview:async(batch,channel)=>{assert.equal(channel,TARGET);assert.ok(batch.length<=25);for(const {item,result} of batch){assert.equal(item.source.privacyStatus,'public');assert.equal(result.automaticPublication,false);assert.notEqual(copies.get(item.videoId),item.fingerprint);copies.set(item.videoId,item.fingerprint);copyWrites++;}return batch.map(x=>x.item.videoId);},
 recentPublicReviewProgress:async(_c,all)=>({discovered:all?1498:200,reviewed:(all?catalog:catalog.slice(0,200)).filter(x=>copies.get(x.videoId)===x.fingerprint).length}),
 listOfflineYoutubeCandidates:async(_c,_v,limit)=>queue.filter(x=>!receipts.has(x.videoId)).slice(0,limit),
 saveOfflinePublicBatch:async(batch,channel)=>{assert.equal(channel,TARGET);assert.ok(batch.length<=25);for(const {item} of batch){assert.ok(!receipts.has(item.videoId));receipts.add(item.videoId);receiptWrites++;}return batch.map(x=>x.item.videoId);}};
 const make=()=>createOfflineYoutubeWorker({store,env:{AMAANA_OFFLINE_YOUTUBE_WORKER:'true',AMAANA_CHANNEL_WIDE_COVERAGE:'true',AMAANA_FULL_PUBLIC_DRAIN:'true'},now:()=>clock,
 liveStatus:()=>({lastLiveRunAt:new Date(clock-1000).toISOString(),lastLiveRunResult:{status:live?'live':'not_live',live}}),
 youtube:{isConnected:async()=>true},seo:{scheduleOfflineBacklog(){networkCalls++;throw Error('quota bypass');}},monetization:{inventoryStatus:async()=>null},channelTags:{},quotaBlock:async()=>({blockedUntil:clock+1000}),logger:{info:()=>{}}});
 const r=await make().run();assert.equal(r.publicCopyCoverage.reviewed,1498);assert.equal(r.publicCopyCoverage.discoveredCoverageComplete,true);assert.equal(r.publicCopyCoverage.catalogScanComplete,false);assert.equal(r.campaign.prepared,1454);assert.equal(copyWrites,1498);assert.equal(receiptWrites,1454);assert.equal(networkCalls,0);
 clock+=300000;const restart=await make().run();assert.equal(restart.publicCopyCoverage.savedThisCycle,0);assert.equal(restart.localSaved,0);assert.equal(copyWrites,1498);
 catalog[1200].fingerprint='v2';clock+=300000;live=true;await make().run();assert.equal(copyWrites,1498);live=false;
 const changed=await make().run();assert.equal(changed.publicCopyCoverage.savedThisCycle,1);assert.equal(changed.publicCopyCoverage.reviewed,1498);assert.equal(copyWrites,1499);assert.equal(networkCalls,0);
});

test('restart receipt measures observed gap but never authorizes work from stale stream evidence',async()=>{
 let t=Date.parse('2026-12-14T18:00:00Z'),saved=null,reads=0,logs=[];
 const store={getOfflineContinuityReceipt:async(channel)=>{assert.equal(channel,TARGET);reads++;return saved;},
 saveOfflineContinuityReceipt:async(channel,receipt)=>{assert.equal(channel,TARGET);saved=receipt;return true;},
 getSeoSyncState:async()=>{throw Error('stale stream must not enter queue');}};
 const make=()=>createOfflineYoutubeWorker({store,env:{AMAANA_OFFLINE_YOUTUBE_WORKER:'true'},now:()=>t,liveStatus:()=>({}),logger:{info:x=>logs.push(JSON.parse(x))}});
 const first=await make().run();
 assert.equal(first.mode,'stream_status_unverified');assert.equal(first.continuityReceiptSaved,true);
 t+=3*3600000;const second=await make().run();
 assert.equal(second.mode,'stream_status_unverified');assert.equal(second.continuityReceiptSaved,true);assert.deepEqual(second.dispatch,[]);
 assert.equal(reads,2);const gap=logs.find(r=>r.event==='amaana_offline_continuity');
 assert.equal(gap.observedGapMs,10800000);assert.equal(gap.continuousExecutionVerified,false);assert.equal(gap.publication,false);
});

test('unknown quota and optional inventory faults do not stop local work or allow API dispatch',async()=>{
 for(const inventoryReadFails of [false,true]){
  const {worker,calls}=fixture({quotaReadFails:true,inventoryReadFails});const r=await worker.run();
  assert.equal(r.mode,'offline_local_only_quota_unknown');assert.equal(r.quotaStatusKnown,false);assert.equal(Object.hasOwn(r,'quotaBlockedUntil'),false);assert.equal(r.localSaved,1);assert.equal(r.directYouTubeApiCalls,0);assert.deepEqual(calls,['local:owned']);
  if(inventoryReadFails)assert.equal(r.queue.monetizationDiscovered,null);
 }
});
test('known exhausted quota still blocks dispatch even when inventory read fails',async()=>{
 const {worker,calls}=fixture({quota:true,inventoryReadFails:true});const r=await worker.run();
 assert.equal(r.mode,'offline_local_only_quota');assert.equal(r.quotaStatusKnown,true);assert.equal(r.localSaved,1);assert.deepEqual(calls,['local:owned']);
});

test('independent specialist lane runs during quota exhaustion without dispatch',async()=>{
 const clock=Date.parse('2026-12-15T08:00:00Z');let saved=0;
 const store={getSeoSyncState:async()=>({channelId:TARGET,enabled:true,completed:true}),seoQueueEligibility:async()=>({total:1,runnableNow:1}),seoCounts:async()=>({}),offlineYoutubeProgress:async()=>({prepared:1000,draftsReady:0,noChange:0,held:1000}),
 listOfflineYoutubeCandidates:async()=>[],listLocalWorkerPreparation:async()=>[{videoId:'abcdefghijk',fingerprint:'a'.repeat(32),source:{channelId:TARGET,privacyStatus:'public',title:'GTA 6',description:'',localizationObservation:{jaLocalization:'not_returned'}}}],
 saveLocalWorkerPreparation:async(_c,_v,b)=>{saved+=b.length;return b.map(x=>x.videoId);}};
 const worker=createOfflineYoutubeWorker({store,env:{AMAANA_OFFLINE_YOUTUBE_WORKER:'true',AMAANA_CHANNEL_WIDE_COVERAGE:'true'},now:()=>clock,liveStatus:()=>({lastLiveRunAt:new Date(clock-1000).toISOString(),lastLiveRunResult:{status:'not_live',live:false}}),youtube:{isConnected:async()=>true},seo:{scheduleOfflineBacklog:()=>assert.fail('quota bypass')},monetization:{inventoryStatus:async()=>null},channelTags:{},quotaBlock:async()=>({blockedUntil:clock+3600000,reason:'daily quota'}),logger:{info:()=>{}}});
 const r=await worker.run();assert.equal(r.mode,'offline_local_only_quota');assert.equal(saved,1);assert.equal(r.localWorkerPreparation.grovePlans,1);assert.equal(r.localWorkerPreparation.sakuraDrafts,1);assert.deepEqual(r.dispatch,[]);
});


test('local general quota reserve stops scheduler dispatch but preserves local preparation',async()=>{
 const date='2026-12-11';
 for(const [units,expected] of [[6999,'offline_queue_checked'],[7000,'offline_local_only_reserve'],[10000,'offline_local_only_reserve']]){
  const {worker,calls}=fixture({quotaSummary:{date,methods:[{bucket:'general',estimatedUnits:units},{bucket:'search',estimatedUnits:100},{bucket:'upload',estimatedUnits:100}]}});
  const r=await worker.run();assert.equal(r.mode,expected);assert.equal(r.localSaved,1);
  assert.equal(r.localQuotaAdmission.generalEstimatedUnits,units);
  if(units>=7000){assert.deepEqual(calls,['local:owned']);assert.equal(r.localQuotaAdmission.retryAt,'2026-12-12T08:00:00.000Z');}
 }
});
test('stale or malformed application quota accounting fails closed for dispatch',async()=>{
 for(const quotaSummary of [{date:'2026-12-10',methods:[]},{date:'2026-12-11',methods:[{bucket:'general',estimatedUnits:-1}]}]){
  const {worker,calls}=fixture({quotaSummary});const r=await worker.run();
  assert.equal(r.mode,'offline_local_only_quota_unknown');assert.deepEqual(calls,['local:owned']);
 }
});


test('stream admission records exact sanitized reasons and never admits busy or stale scans',()=>{
 const {streamAdmission}=require('../src/offline-youtube-worker');
 const now=Date.parse('2026-12-15T20:00:00Z');
 const fresh={lastLiveRunAt:new Date(now-1000).toISOString(),lastLiveRunResult:{status:'not_live',live:false}};
 for(const [patch,reason] of [[{liveRunning:true},'scan_in_progress'],[{lastLiveRunError:'private error data'},'scan_failed'],[{lastLiveRunResult:{notConnected:true}},'not_connected'],[{lastLiveRunAt:null},'missing_or_invalid_timestamp'],[{lastLiveRunAt:new Date(now-13*60000).toISOString()},'stale_observation'],[{lastLiveRunResult:{status:'idle',live:false}},'unconfirmed_scan_result']]){
  const r=streamAdmission({...fresh,...patch},now);
  assert.equal(r.mode,'stream_status_unverified');assert.equal(r.reason,reason);
  assert.doesNotMatch(JSON.stringify(r),/private error data/);
 }
 assert.equal(streamAdmission(fresh,now).reason,'offline_confirmed');
 assert.equal(streamAdmission({...fresh,lastLiveRunResult:{live:true}},now).mode,'twitch_live');
});
