'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {archivedMonetizationRequest}=require('../src/youtube');
const target='UC8C-RJ78JgAYHcNzptz2r7w';
const row={id:'aaaaaaaaaaa',etag:'version',snippet:{channelId:target},status:{privacyStatus:'public',lifeCycleStatus:'complete'},monetizationDetails:{eligibleForAdsMonetization:true,adsMonetizationStatus:'off'}};
test('archive request changes only monetization settings and preserves schedule',()=>{
 assert.deepEqual(archivedMonetizationRequest(row,target),{id:row.id,monetizationDetails:{adsMonetizationStatus:'on',cuepointSchedule:{enabled:false}}});
 const b=structuredClone(row);b.monetizationDetails.cuepointSchedule={enabled:true,ytOptimizedCuepointConfig:'medium'};
 assert.deepEqual(archivedMonetizationRequest(b,target).monetizationDetails.cuepointSchedule,b.monetizationDetails.cuepointSchedule);
});
test('archive request refuses foreign, nonpublic, active, unversioned, ineligible and ambiguous inputs',()=>{
 for(const mutate of [b=>b.snippet.channelId='other',b=>b.status.privacyStatus='private',b=>b.status.lifeCycleStatus='live',b=>delete b.etag,b=>b.monetizationDetails.eligibleForAdsMonetization=false,b=>delete b.monetizationDetails.adsMonetizationStatus,b=>b.monetizationDetails.cuepointSchedule={enabled:true,pauseAdsUntil:'2099-01-01'}]){
 const b=structuredClone(row);mutate(b);assert.throws(()=>archivedMonetizationRequest(b,target));
 }
 assert.throws(()=>archivedMonetizationRequest(row,'other'));
});
