'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {normalizeSource}=require('../src/seo-package');
test('catalog distinguishes positive, negative and unknown caption availability',()=>{
 const video={snippet:{title:'Owned gameplay',channelId:'UC8C-RJ78JgAYHcNzptz2r7w'},status:{privacyStatus:'public'},contentDetails:{duration:'PT2M'}};
 for(const [flag,expected] of [['true',true],['false',false],[undefined,undefined],['unexpected',undefined]]){
  const source=normalizeSource({...video,contentDetails:{...video.contentDetails,caption:flag}});
  assert.equal(source.captionAvailable,expected);
  assert.equal(source.durationSeconds,120);
  assert.equal(source.privacyStatus,'public');
  assert.equal(source.title,'Owned gameplay');
 }
});
