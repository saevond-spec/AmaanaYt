'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {snapshot,activeRows,trendPrioritySql}=require('../src/vidiq-trend-priority');
const now=Date.parse('2026-12-12T05:00:00Z');
test('dated vidIQ estimates provide positive bounded relevance weights',()=>{
 const rows=activeRows(now);assert.equal(rows.length,6);
 for(const row of rows){assert.ok(row.priority>0);assert.equal(row.priority,Math.round(100*Math.log10(1+row.volume)*(1-row.competition/100)));}
 assert.ok(rows.find(x=>x.keyword==='naraka bladepoint gameplay').priority>rows.find(x=>x.keyword==='arc raiders gameplay').priority);
});
test('priority excludes unrelated content and expires to neutral ordering',()=>{
 const sql=trendPrioritySql(now);assert.match(sql,/privacyStatus'='public'/);assert.match(sql,/arc raiders/);assert.match(sql,/naraka bladepoint/);assert.match(sql,/pvp\|clutch\|duel/);
 assert.doesNotMatch(sql,/baixar|gta 6|bogg|drunken goddess/);
 assert.equal(activeRows(Date.parse(snapshot.expiresAt)).length,0);
 assert.equal(trendPrioritySql(Date.parse(snapshot.expiresAt)),'(CASE WHEN 1=1 THEN 0 END)');
 assert.equal(activeRows(now-86400000).length,0);
});
