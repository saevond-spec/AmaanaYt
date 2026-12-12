'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {active,assets,filterGraph,verifyAsset,snapshot}=require('../src/trend-audio-editor');
test('dated observed chart expires; chart tracks never become licensed assets',()=>{
 assert.equal(active(Date.parse('2026-12-12T12:00:00Z')),true);
 assert.equal(active(Date.parse('2026-12-19T00:00:00Z')),false);
 assert.equal(active(NaN),false);
 assert.equal(assets.length,2);
 for(const a of assets){assert.equal(a.license,'CC0-1.0');assert.match(a.sha1,/^[a-f0-9]{40}$/);assert.equal(verifyAsset(a,Buffer.from('not actual media')),false);assert.ok(!snapshot.sounds.some(s=>s.title===a.title));}
});
test('bounded FFmpeg mixing preserves game audio and supports silent source',()=>{
 const a=filterGraph(20,true),b=filterGraph(20,false);
 assert.match(a,/\[0:a:0\]/);assert.match(a,/amix=inputs=3/);assert.match(a,/alimiter=limit=0.89/);
 assert.doesNotMatch(b,/\[0:a:0\]/);assert.match(b,/amix=inputs=2/);
 assert.throws(()=>filterGraph(61,true));assert.throws(()=>filterGraph(NaN,false));
});

test('single pass preview retains the full landscape and uses the same verified audio graph',()=>{
 const {fastGraph}=require('../src/trend-audio-editor');
 const g=fastGraph(10,true);
 assert.match(g,/fps=24,scale=360:640/);
 assert.match(g,/pad=360:640/);
 assert.match(g,/eq=contrast=/);
 assert.match(g,/\[0:a:0\]/);
 assert.match(g,/amix=inputs=3/);
 assert.throws(()=>fastGraph(61,true));
});
