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
