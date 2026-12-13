'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {reviewUploadCandidates}=require('../src/upload-reconciliation-audit');
const draft={id:'d',title:'Game highlight',description:'Actual clip',duration:30,youtubeUploadIntentCreatedAt:'2026-12-12T01:00:00Z'};
const video={videoId:'abcdefghijk',linked:false,source:{channelId:'c',privacyStatus:'private',title:draft.title,description:draft.description,durationSeconds:30,publishedAt:'2026-12-12T01:01:00Z'}};
test('candidate review rejects identity, visibility, timing, duration and metadata mismatches',()=>{
 for(let mask=0;mask<256;mask++){
  const v={...video,linked:!!(mask&1),source:{...video.source,channelId:mask&2?'other':'c',privacyStatus:mask&4?'public':'private',title:mask&8?'different':draft.title,description:mask&16?'different':draft.description,durationSeconds:mask&32?50:30,publishedAt:mask&64?'2026-12-10T01:00:00Z':video.source.publishedAt}};
  const r=reviewUploadCandidates([draft],[v],'c',!(mask&128));
  assert.equal(r.uniqueReviewCandidates,mask===0?1:0);
  assert.equal(r.automaticBinding,false);assert.equal(r.automaticRetry,false);
 }
});
test('shared and duplicate candidates are never bound',()=>{
 const r=reviewUploadCandidates([draft,{...draft,id:'other'}],[video],'c',true);
 assert.equal(r.uniqueReviewCandidates,0);assert.equal(r.ambiguous,2);
 const s=reviewUploadCandidates([draft],[video,{...video,videoId:'abcdefghij2'}],'c',true);
 assert.equal(s.uniqueReviewCandidates,0);assert.equal(s.ambiguous,1);
});
test('missing evidence stays held; incomplete catalog cannot authorize a match',()=>{
 assert.equal(reviewUploadCandidates([{...draft,description:''}],[video],'c',true).insufficientEvidence,1);
 assert.equal(reviewUploadCandidates([draft],[video],'c',false).rows[0].state,'catalog_incomplete');
 assert.equal(reviewUploadCandidates([draft],[],'c',true).noCachedMatch,1);
});

test('missing timestamp allows metadata-only review, never binding or retry',()=>{
 const legacy={...draft,youtubeUploadIntentCreatedAt:null};
 const r=reviewUploadCandidates([legacy],[video],'c',true);
 assert.equal(r.metadataOnlyReviewCandidates,1);assert.equal(r.uniqueReviewCandidates,0);
 assert.equal(r.automaticBinding,false);assert.equal(r.automaticRetry,false);
 assert.equal(reviewUploadCandidates([legacy],[video],'c',false).rows[0].state,'catalog_incomplete');
 assert.equal(reviewUploadCandidates([legacy,{...draft,id:'other'}],[video],'c',true).ambiguous,2);
 assert.equal(reviewUploadCandidates([legacy],[],'c',true).missingTimestampNoMatch,1);
});

test('nonprivate exact owner matches are separately reported for review only',()=>{
 for(const visibility of ['public','unlisted']){
  const v={...video,source:{...video.source,privacyStatus:visibility}};
  for(const d of [draft,{...draft,youtubeUploadIntentCreatedAt:null}]){
   const r=reviewUploadCandidates([d],[v],'c',true);
   assert.equal(r.nonprivateReviewCandidates,1);assert.equal(r.uniqueReviewCandidates,0);
   assert.equal(r.rows[0].candidateVisibility,visibility);
   assert.equal(r.rows[0].candidateVideoId,v.videoId);
   assert.equal(r.automaticBinding,false);assert.equal(r.automaticRetry,false);
   assert.equal(reviewUploadCandidates([d],[v],'c',false).rows[0].candidateVideoId,null);
   assert.equal(reviewUploadCandidates([d],[{...v,linked:true}],'c',true).nonprivateReviewCandidates,0);
  }
 }
});
test('cross-visibility duplicate and conflicting visibility evidence stays held',()=>{
 const pub={...video,videoId:'abcdefghij2',source:{...video.source,privacyStatus:'public'}};
 for(const rows of [[video,pub],[video,{...pub,videoId:video.videoId}]]){
  const r=reviewUploadCandidates([draft],rows,'c',true);
  assert.equal(r.ambiguous,1);assert.equal(r.rows[0].candidateVideoId,null);
 }
});
