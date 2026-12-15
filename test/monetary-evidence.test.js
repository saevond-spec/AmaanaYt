'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {CHANNEL,SCOPE,hasMonetaryScope,monetaryQuery,parseMonetaryReport}=require('../src/monetary-evidence');
const query=monetaryQuery(Date.parse('2026-12-15T12:00:00Z'));
const headers=['video',...query.metrics.split(',')].map((name,i)=>({name,columnType:i?'METRIC':'DIMENSION'}));
test('official read-only query is pinned and bounded',()=>{
 assert.equal(query.ids,'channel=='+CHANNEL);assert.equal(query.startDate,'2026-11-15');assert.equal(query.endDate,'2026-12-12');assert.equal(query.maxResults,200);assert.equal(query.sort,'-estimatedRevenue');
 assert.equal(hasMonetaryScope({scope:SCOPE}),true);assert.equal(hasMonetaryScope({scope:'https://www.googleapis.com/auth/yt-analytics.readonly'}),false);
});
test('historical ad observations never establish current monetization or complete coverage',()=>{
 const report=parseMonetaryReport({columnHeaders:headers,rows:[['abcdefghijk',80,2,1,10,14],['lmnopqrstuv',10,0,0,0,0]]},query);
 assert.equal(report.returnedVideos,2);assert.equal(report.historicalAdActivityVideos,1);
 assert.equal(report.videos[0].currentMonetizationVerified,false);assert.equal(report.videos[1].historicalAdActivity,false);
 assert.equal(report.automaticActivation,false);assert.equal(report.coverageComplete,false);
});
test('reject malformed rows and duplicate IDs; empty reports are never proof ads are off',()=>{
 for(const rows of [[['bad',1,0,0,0,0]],[['abcdefghijk',-1,0,0,0,0]],[['abcdefghijk',1,0,0,0,0],['abcdefghijk',1,0,0,0,0]]])assert.equal(parseMonetaryReport({columnHeaders:headers,rows},query),null);
 assert.equal(parseMonetaryReport({columnHeaders:headers},query).coverageComplete,false);
 assert.equal(parseMonetaryReport({columnHeaders:headers.slice(1),rows:[]},query),null);
});
