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
