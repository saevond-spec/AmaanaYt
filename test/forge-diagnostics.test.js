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

test('Forge recognizes fresh local quota exhaustion without inventing a Google quota error',()=>{
 const localQuotaAdmission={scope:'application_attempts_only',blocked:true,generalEstimatedUnits:7001,limit:7000,retryAt:new Date(now+60000).toISOString()};
 const offline={checkedAt:new Date(now).toISOString(),mode:'offline_local_only_reserve',localQuotaAdmission};
 assert.deepEqual(forgeDiagnostics({offline},now).findings.map(f=>f.id),['local_quota_hold']);
 for(const patch of [{scope:'unknown'},{blocked:false},{generalEstimatedUnits:6999},{retryAt:new Date(now).toISOString()},{limit:0}]){
  assert.deepEqual(forgeDiagnostics({offline:{...offline,localQuotaAdmission:{...localQuotaAdmission,...patch}}},now).findings,[]);
 }
 assert.deepEqual(forgeDiagnostics({offline:{...offline,checkedAt:new Date(now-900001).toISOString()}},now).findings.map(f=>f.id),['evidence_stale']);
});
test('Forge reports missing stream evidence without interpreting it as a confirmed offline stream',()=>{
 const r=forgeDiagnostics({offline:{checkedAt:new Date(now).toISOString(),mode:'stream_status_unverified'}},now);
 assert.deepEqual(r.findings.map(f=>f.id),['stream_evidence_unverified']);
 assert.equal(r.findings[0].automaticWrite,false);
});
