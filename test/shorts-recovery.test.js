const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createShortsRecovery}=require('../src/shorts-recovery');
const {recoveryAdmission}=require('../src/shorts-recovery-admission');
function fixture(){
 let now=Date.parse('2026-12-15T07:59:00Z'),block=null,grant={createdAt:now-60000,tokens:{refresh_token:'fake'}},calls=0,fail=false;
 let ledger=null;
 const store={getPendingShortsGrant:async()=>grant,getYoutubeDataApiQuotaBlock:async()=>block,claimShortsRecoveryAttempt:async(...args)=>{const r=recoveryAdmission(ledger,...args);if(r.next)ledger=r.next;return {state:r.state}}};
 const channel={verifyPending:async()=>{calls++;if(fail)throw Error('temporary error');grant=null;return {connected:true}}};
 const make=()=>createShortsRecovery({channel,store,now:()=>now});
 return {runner:make(),restart:make,advance:n=>{now+=n},blockUntil:n=>{block={blockedUntil:now+n}},calls:()=>calls,fail:()=>{fail=true},clear:()=>{grant=null}};
}
test('no pending grant means no verification call',async()=>{const f=fixture();f.clear();assert.equal((await f.runner.run()).state,'no_pending');assert.equal(f.calls(),0)});
test('saved grant remains untouched until quota reset, then verifies',async()=>{const f=fixture();f.blockUntil(60000);assert.equal((await f.runner.run()).state,'quota_paused');assert.equal(f.calls(),0);f.advance(60001);assert.equal((await f.runner.run()).state,'verified');assert.equal((await f.runner.run()).state,'no_pending');assert.equal(f.calls(),1)});
test('transient errors are throttled and bounded',async()=>{const f=fixture();f.fail();for(let i=0;i<4;i++){assert.equal((await f.runner.run()).state,'verification_deferred');assert.equal((await f.runner.run()).state,i===3?'manual_review':'cooldown');f.advance(900001)}assert.equal((await f.runner.run()).state,'manual_review');assert.equal(f.calls(),4)});
test('parallel scheduler calls cannot duplicate verification',async()=>{const f=fixture();const results=await Promise.all([f.runner.run(),f.runner.run()]);assert.equal(results[0].state,'verified');assert.equal(results[1].state,'busy');assert.equal(f.calls(),1)});

test('retry limit survives restart and overlapping worker instances',async()=>{const f=fixture();f.fail();let r=f.runner;for(let i=0;i<4;i++){const results=await Promise.all([r.run(),f.restart().run()]);assert.equal(results.filter(x=>x.state==='verification_deferred').length,1);f.advance(900001);r=f.restart();}assert.equal((await r.run()).state,'manual_review');assert.equal(f.calls(),4)});
test('superseded and future grants fail closed',()=>{const now=100000000;const r=recoveryAdmission(null,now,now,900000,4);assert.equal(recoveryAdmission(r.next,now-1,now,900000,4).state,'superseded');assert.throws(()=>recoveryAdmission(null,now+1,now,900000,4));});
test('new grant receives independent budget',()=>{const now=100000000;const old={grantAt:now-1,attempts:4,nextAt:now+900000};const r=recoveryAdmission(old,now,now,900000,4);assert.equal(r.state,'admitted');assert.equal(r.next.attempts,1);});
