'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createMonetizationWorker}=require('../src/monetization-worker');
const {createChannelMonetizationInventory}=require('../src/channel-monetization-inventory');
const target='UC8C-RJ78JgAYHcNzptz2r7w';
test('live monetization holds missing eligibility or ad state without mutating it',async()=>{
 const make=(id,monetizationDetails)=>({id,snippet:{channelId:target},status:{privacyStatus:'public',lifeCycleStatus:'ready'},monetizationDetails});
 const rows=[make('aaaaaaaaaaa',{}),make('bbbbbbbbbbb',{eligibleForAdsMonetization:true}),make('ccccccccccc',{eligibleForAdsMonetization:false}),make('ddddddddddd',{eligibleForAdsMonetization:true,adsMonetizationStatus:'off'}),make('eeeeeeeeeee',{adsMonetizationStatus:'on'})];
 const attempts=[];
 const youtube={isConnected:async()=>true,ownedChannel:async()=>({id:target}),assertTargetChannel:async()=>{},listOwnedBroadcasts:async()=>rows,enablePublicBroadcastAds:async b=>{attempts.push(b.id);}};
 const worker=createMonetizationWorker({store:{},youtube,env:{YOUTUBE_PUBLIC_LIVE_MONETIZATION:'true'},logger:{}});
 const report=await worker.run();
 assert.equal(report.unknown,2);assert.equal(report.ineligible,1);assert.equal(report.alreadyOn,1);assert.equal(report.enabledNow,1);assert.deepEqual(attempts,['ddddddddddd']);
});
test('recent activation count requires fresh current ads-on evidence',async()=>{
 const now=Date.UTC(2026,11,13,18),day=86400000;
 const row=(monetization,checkedAt)=>({privacy:'public',monetization,checkedAt,enabledAt:now-1000});
 const state={version:1,channelId:target,mode:'idle',videos:{aaaaaaaaaaa:row('on',now-1000),bbbbbbbbbbb:row('off',now-1000),ccccccccccc:row('on',now-day-1),ddddddddddd:row(null,now-1000),eeeeeeeeeee:row('on',now+1)}};
 const inventory=createChannelMonetizationInventory({store:{getMonetizationInventory:async()=>state},youtube:{},callApi:async f=>f(),now:()=>now});
 const report=await inventory.status();
 assert.equal(report.newlyMonetized,1);
});


test('local reserve denial at owned-channel lookup pauses repeated monetization attempts',async()=>{
 let reads=0;const retryAt=Date.now()+3600000;
 const error=Object.assign(Error('Amaana general quota reserve reached; defer until the next quota window'),{code:'AMAANA_LOCAL_QUOTA_RESERVE',status:429,localQuotaRetryAt:retryAt});
 const worker=createMonetizationWorker({store:{},youtube:{isConnected:async()=>true,ownedChannel:async()=>{reads++;throw error;}},
 env:{YOUTUBE_PUBLIC_LIVE_MONETIZATION:'true'},logger:{}});
 const result=await worker.run();await worker.run();await worker.run();
 assert.equal(reads,1);assert.equal(result.localQuotaDeferred,true);
 assert.equal(result.localQuotaRetryAt,new Date(retryAt).toISOString());assert.equal(result.quotaBlocked,false);
 assert.equal(result.enabledNow,0);
});
test('reserve denial during ad activation stops remaining writes and never counts an activation',async()=>{
 const rows=['aaaaaaaaaaa','bbbbbbbbbbb'].map(id=>({id,snippet:{channelId:target},status:{privacyStatus:'public',lifeCycleStatus:'ready'},monetizationDetails:{eligibleForAdsMonetization:true,adsMonetizationStatus:'off'}}));
 let attempts=0;const error=Object.assign(Error('Amaana general quota reserve reached'),{code:'AMAANA_LOCAL_QUOTA_RESERVE',status:429,localQuotaRetryAt:Date.now()+3600000});
 const worker=createMonetizationWorker({store:{},youtube:{isConnected:async()=>true,ownedChannel:async()=>({id:target}),assertTargetChannel:async()=>{},listOwnedBroadcasts:async()=>rows,enablePublicBroadcastAds:async()=>{attempts++;throw error;}},
 env:{YOUTUBE_PUBLIC_LIVE_MONETIZATION:'true'},logger:{}});
 const r=await worker.run();await worker.run();
 assert.equal(attempts,1);assert.equal(r.enabledNow,0);assert.equal(r.localQuotaDeferred,true);assert.equal(r.quotaBlocked,false);
});
