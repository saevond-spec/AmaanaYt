'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {uploadEvidence,singleClipDescription}=require('../src/upload-intent-evidence');
const {reviewUploadCandidates}=require('../src/upload-reconciliation-audit');
const draft={id:'d',sourceType:'twitch_vod',discoverySource:'twitch_community_clip',title:'Clip',duration:30,twitchClipId:'ActualClip',youtubeUploadIntentCreatedAt:'2026-12-12T01:00:00Z'};
test('missing evidence matrix and conservative reconstruction',()=>{
 for(let mask=0;mask<32;mask++){
  const d={...draft,title:mask&1?'':'Clip',duration:mask&2?0:30,youtubeUploadIntentCreatedAt:mask&4?null:draft.youtubeUploadIntentCreatedAt,twitchClipId:mask&8?null:'ActualClip',description:mask&16?'Saved description':''};
  const expected=[mask&1?'title':null,mask&8&&!(mask&16)?'description':null,mask&2?'duration':null,mask&4?'intent_time':null].filter(Boolean);
  assert.deepEqual(uploadEvidence(d).missing,expected);
 }
});
test('recorded intent wins over later draft edits',()=>{
 const e=uploadEvidence({...draft,youtubeUploadMetadata:{title:'Original',description:'Original text',duration:31}});
 assert.equal(e.title,'Original');assert.equal(e.description,'Original text');assert.equal(e.duration,31);assert.equal(e.descriptionProvenance,'recorded_intent');
});
test('legacy reconstructed description is only a candidate, never a binding',()=>{
 const description=singleClipDescription(draft);
 const v={videoId:'abcdefghijk',source:{channelId:'c',privacyStatus:'private',title:draft.title,description,durationSeconds:30,publishedAt:'2026-12-12T01:01:00Z'}};
 const r=reviewUploadCandidates([draft],[v],'c',true);
 assert.equal(r.uniqueReviewCandidates,1);assert.equal(r.automaticBinding,false);assert.equal(r.automaticRetry,false);
 assert.equal(r.rows[0].descriptionProvenance,'reconstructed_review_only');
});
