'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {generationPrioritySql,officialSignalSql}=require('../src/seo-generation-priority');
const base=Date.parse('2026-12-12T00:00:00Z');
test('market ordering protects fresh unattempted public videos before archive recency',()=>{
 const sql=generationPrioritySql({marketEnabled:true,now:base});
 assert.ok(sql.indexOf('last_attempt_at')<sql.indexOf('48 hours'));
 assert.ok(sql.indexOf('48 hours')<sql.indexOf('ceasefire'));
 assert.ok(sql.indexOf('ceasefire')<sql.indexOf('naraka bladepoint'));
 assert.match(officialSignalSql(base),/privacyStatus'='public'/);
 assert.match(officialSignalSql(base),/arc raiders/);
});
test('market signals expire and disabled channels keep the legacy ordering',()=>{
 for(let day=-3;day<=14;day++)for(const enabled of [true,false]){
  const sql=generationPrioritySql({marketEnabled:enabled,now:base+day*86400000});
  const active=enabled&&day>=0&&day<7;
  assert.equal(sql.includes('ceasefire'),active);
  assert.equal(sql.includes('naraka bladepoint'),active);
  if(!enabled)assert.equal(sql,'(CASE WHEN 1=1 THEN 0 END)');
 }
});

test('substantive evidence scheduling preserves existing ownership, admission and locking gates',()=>{
 const sql=require('node:fs').readFileSync(require.resolve('../src/store'),'utf8');
 const start=sql.indexOf('async function claimSeoVideo('),end=sql.indexOf('\nasync function ',start+1);
 assert.ok(start>=0&&end>start);
 const claim=sql.slice(start,end);
 assert.match(claim,/r\.fingerprint=\$\{recentReviewFingerprint\}/);
 assert.match(claim,/r\.channel_id=\$2/);
 assert.match(claim,/r\.result->>'substantive'='true'/);
 assert.match(claim,/r\.result->>'automaticPublication'='false'/);
 assert.ok(claim.indexOf('last_attempt_at >=')<claim.indexOf('amaana_recent_public_review'));
 assert.match(claim,/FOR UPDATE OF p SKIP LOCKED/);
 assert.match(claim,/next_attempt_at IS NULL OR next_attempt_at <= NOW\(\)/);
});
