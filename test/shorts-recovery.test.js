const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createShortsRecovery}=require('../src/shorts-recovery');
function fixture(){
 let now=Date.parse('2026-12-15T07:59:00Z'),block=null,grant={createdAt:now-60000,tokens:{refresh_token:'fake'}},calls=0,fail=false;
 const store={getPendingShortsGrant:async()=>grant,getYoutubeDataApiQuotaBlock:async()=>block};
 const channel={verifyPending:async()=>{calls++;if(fail)throw Error('temporary error');grant=null;return {connected:true}}};
 return {runner:createShortsRecovery({channel,store,now:()=>now}),advance:n=>{now+=n},blockUntil:n=>{block={blockedUntil:now+n}},calls:()=>calls,fail:()=>{fail=true},clear:()=>{grant=null}};
}
test('no pending grant means no verification call',async()=>{const f=fixture();f.clear();assert.equal((await f.runner.run()).state,'no_pending');assert.equal(f.calls(),0)});
test('saved grant remains untouched until quota reset, then verifies',async()=>{const f=fixture();f.blockUntil(60000);assert.equal((await f.runner.run()).state,'quota_paused');assert.equal(f.calls(),0);f.advance(60001);assert.equal((await f.runner.run()).state,'verified');assert.equal((await f.runner.run()).state,'no_pending');assert.equal(f.calls(),1)});
test('transient errors are throttled and bounded',async()=>{const f=fixture();f.fail();for(let i=0;i<4;i++){assert.equal((await f.runner.run()).state,'verification_deferred');assert.equal((await f.runner.run()).state,i===3?'manual_review':'cooldown');f.advance(900001)}assert.equal((await f.runner.run()).state,'manual_review');assert.equal(f.calls(),4)});
test('parallel scheduler calls cannot duplicate verification',async()=>{const f=fixture();const results=await Promise.all([f.runner.run(),f.runner.run()]);assert.equal(results[0].state,'verified');assert.equal(results[1].state,'busy');assert.equal(f.calls(),1)});
