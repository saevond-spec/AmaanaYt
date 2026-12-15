const {test}=require('node:test');
const assert=require('node:assert/strict');
const {councilReasoning}=require('../src/evidence-reasoning');
const now=Date.parse('2026-12-15T05:45:00Z');
const snap={offline:{checkedAt:new Date(now).toISOString(),quotaBlockedUntil:new Date(now+3600000).toISOString(),privateReview:{shortDurationCandidates:327,descriptionMissing:2246,sourceMediaVerified:false},uploadReconciliation:{ambiguous:2}},readback:{titleMismatches:5}};
test('quota hold ranks local alternatives without proposing external writes',()=>{const r=councilReasoning(snap,now);assert.equal(r.fresh,true);assert.equal(r.primary,'quota_wait');assert.equal(r.ranked.find(p=>p.id==='metadata_readback').feasible,false);assert.equal(r.ranked.filter(p=>p.feasible).every(p=>p.quota===0),true);assert.equal(r.publication,false);});
test('stale evidence never qualifies as current catalog evidence',()=>{const r=councilReasoning(snap,now+900001);assert.equal(r.fresh,false);assert.equal(r.primary,null);assert.equal(r.critique.staleEvidence,true);});
test('clear quota enables readback when mismatch evidence exists',()=>{const r=councilReasoning({...snap,offline:{...snap.offline,quotaBlockedUntil:null}},now);assert.equal(r.ranked.find(p=>p.id==='metadata_readback').feasible,true);assert.equal(r.ranked.find(p=>p.id==='quota_wait').feasible,false);});
test('creative alternatives are distinct and remain hypotheses until footage validation',()=>{const r=councilReasoning({},now);assert.equal(new Set(r.creative.map(c=>c.id)).size,4);assert.equal(r.creative.every(c=>c.requires.includes('ownedFootage')&&!c.publicationAllowed),true);assert.equal(r.critique.actualCreativePerformanceVerified,false);assert.equal(r.additionalExternalApiCalls,0);});
