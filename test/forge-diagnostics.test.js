const {test}=require('node:test');
const assert=require('node:assert/strict');
const {forgeDiagnostics}=require('../src/forge-diagnostics');
const now=Date.parse('2026-12-15T06:00:00Z');
test('Forge differentiates quota and ownership issues from code defects',()=>{
 const r=forgeDiagnostics({offline:{checkedAt:new Date(now).toISOString(),quotaBlockedUntil:new Date(now+60000).toISOString(),uploadReconciliation:{ambiguous:2},privateReview:{descriptionMissing:5}},monetization:{regularVideoAction:'studio_required'}},now);
 assert.deepEqual(r.findings.map(f=>f.id),['quota_hold','uncertain_uploads','missing_descriptions','studio_permission']);
 assert.equal(r.findings.every(f=>!f.automaticWrite),true);
 assert.equal(r.automaticMerge,false);
});
test('stale evidence cannot trigger repair decisions on old backlog',()=>{
 const r=forgeDiagnostics({offline:{checkedAt:new Date(now-900001).toISOString(),privateReview:{descriptionMissing:1000}}},now);
 assert.deepEqual(r.findings.map(f=>f.id),['evidence_stale']);
});
