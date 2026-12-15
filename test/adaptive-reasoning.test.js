const {test}=require('node:test');
const assert=require('node:assert/strict');
const {councilReasoning}=require('../src/evidence-reasoning');
const {adaptiveReasoning,critique}=require('../src/adaptive-reasoning');
const now=Date.parse('2026-12-15T06:00:00Z');
test('exhaustive 384 scenario simulation: stale evidence, quota, missing and varying counts',()=>{
 let cases=0;
 for(const fresh of [true,false])
 for(const quota of [null,new Date(now+3600000).toISOString(),undefined])
 for(const ambiguous of [undefined,0,1,100])
 for(const descriptions of [undefined,0,1,2246])
 for(const source of [undefined,0,1,327]){
  const snap={offline:{checkedAt:new Date(now-(fresh?0:900001)).toISOString(),quotaBlockedUntil:quota,privateReview:{descriptionMissing:descriptions,shortDurationCandidates:source,sourceMediaVerified:false},uploadReconciliation:{ambiguous}},readback:{titleMismatches:1},campaign:{freshViewSamples:10}};
  const result=adaptiveReasoning(councilReasoning(snap,now),snap,now);
  assert.equal(result.variants.length,8);
  assert.equal(new Set(result.variants.map(v=>v.id)).size,8);
  assert.ok(result.variants.every(v=>v.publicationAllowed===false));
  assert.equal(result.publication,false);
  assert.equal(result.learning.weightsUpdated,false);
  if(!fresh)assert.equal(result.primary,null);
  if(quota!==null)assert.ok(result.ranked.every(p=>!p.eligible||p.quota===0));
  if(result.primary)assert.equal(result.ranked[0].eligible,true);
  cases++;
 }
 assert.equal(cases,384);
});
test('critic denies publication and unresolved uploads independently',()=>{
 const ctx={fresh:true,quotaClear:true,ambiguous:1};
 assert.equal(critique({id:'new_upload',score:100,quota:0},ctx).accepted,false);
 assert.equal(critique({id:'publish',score:100,quota:0,requiresPublication:true},ctx).accepted,false);
 assert.equal(critique({id:'readback',score:100,quota:1},{...ctx,quotaClear:false}).accepted,false);
});
test('backlog pressure changes priorities without inventing learning outcomes',()=>{
 const build=n=>{const s={offline:{checkedAt:new Date(now).toISOString(),quotaBlockedUntil:null,privateReview:{descriptionMissing:n}},campaign:{freshViewSamples:50}};return adaptiveReasoning(councilReasoning(s,now),s,now);};
 const a=build(1),b=build(2246);
 assert.ok(b.ranked.find(x=>x.id==='description_evidence').adjustedScore>a.ranked.find(x=>x.id==='description_evidence').adjustedScore);
 assert.equal(b.learning.formatOutcomeReceipts,0);
 assert.equal(b.learning.weightsUpdated,false);
});
