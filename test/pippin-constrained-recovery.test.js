'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {canonicalLocator,reviewConstrainedCandidates}=require('../src/pippin-constrained-recovery');
const d={id:'draft',title:'Downtown vehicle racing challenge',duration:30,description:'https://www.twitch.tv/videos/1234?t=85s'};
const v={videoId:'abcdefghijk',linked:false,source:{channelId:'c',privacyStatus:'private',title:'Edited title',description:'https://twitch.tv/videos/1234?t=1m25s',durationSeconds:30,publishedAt:'2026-12-12T00:00:00Z'}};
const prior=(ds=[d])=>({rows:ds.map(x=>({draftId:x.id,state:'missing_timestamp_no_match'}))});
const run=(ds=[d],vs=[v],complete=true)=>reviewConstrainedCandidates(ds,vs,'c',complete,prior(ds));
test('canonical equivalent source timestamps and clip URLs retain exact locator identity',()=>{
 assert.equal(canonicalLocator(d.description),canonicalLocator(v.source.description));
 assert.equal(canonicalLocator('https://clips.twitch.tv/TestSlug'),canonicalLocator('https://www.twitch.tv/saevond/clip/TestSlug'));
 assert.equal(canonicalLocator('https://twitch.tv/videos/1234?t=85s&t=86s'),null);
 assert.equal(canonicalLocator('https://twitch.tv/videos/1234?t=85s https://twitch.tv/videos/1234?t=86s'),null);
});
test('renamed title with canonical locator is review only',()=>{
 const r=run();assert.equal(r.uniqueReviewCandidates,1);assert.equal(r.rows[0].candidate.locatorMatch,true);
 assert.equal(r.rows[0].identityVerified,false);assert.equal(r.automaticBinding,false);assert.equal(r.automaticRetry,false);
});
test('high title overlap and close duration yields a separate weak clue',()=>{
 const candidate={...v,source:{...v.source,title:'Vehicle Racing Downtown Challenge!',description:'Edited metadata',durationSeconds:30.5}};
 assert.equal(run([d],[candidate]).uniqueReviewCandidates,1);
 for(const patch of [{title:'Racing gameplay'},{durationSeconds:31.5},{description:'https://twitch.tv/videos/1234?t=86s'}])
 assert.equal(run([d],[{...candidate,source:{...candidate.source,...patch}}]).uniqueReviewCandidates,0);
});
test('foreign, linked, incomplete, conflicting and shared candidates are never selected',()=>{
 for(const vs of [[{...v,linked:true}],[{...v,source:{...v.source,channelId:'other'}}],[v,{...v,videoId:'abcdefghij2'}],[v,v]])assert.equal(run([d],vs).uniqueReviewCandidates,0);
 assert.equal(run([d],[v],false).uniqueReviewCandidates,0);
 assert.equal(run([d,{...d,id:'second'}],[v]).uniqueReviewCandidates,0);
 assert.equal(run([d],Array(5001).fill(v)).state,'incomplete_or_over_limit');
});
