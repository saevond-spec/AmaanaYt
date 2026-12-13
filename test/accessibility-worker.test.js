'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {CHANNEL,captionEvidence,createAccessibilityWorker}=require('../src/accessibility-worker');
const videoId='abcdefghijk';
const track=(id,language,extra={})=>({id,snippet:{videoId,language,isDraft:false,status:'serving',trackKind:'standard',...extra}});
test('caption inventory distinguishes available captions from drafts, failed tracks and quality claims',()=>{
 const r=captionEvidence(videoId,[track('1','en',{trackKind:'ASR'}),track('2','ja'),track('3','es',{isDraft:true}),track('4','fr',{status:'failed'})]);
 assert.deepEqual(r.languages,['en','ja']);assert.equal(r.servingTracks,2);assert.equal(r.automaticTracks,1);
 assert.equal(r.ccQuality,'unverified');assert.equal(r.dubbing,'studio_required');assert.equal(r.audioDescription,'studio_and_source_required');
 assert.ok(r.missingPriorityLanguages.includes('es'));
 assert.equal(captionEvidence(videoId,[]).captionState,'no_serving_tracks_returned');
 assert.throws(()=>captionEvidence(videoId,[track('1','en',{videoId:'foreign'})]),/Incomplete/);
 assert.throws(()=>captionEvidence(videoId,[track('1','en'),track('1','ja')]),/Incomplete/);
});
test('Hana audits owned public video, persists evidence, respects claim hold across restart',async()=>{
 let claimAvailable=true,calls=0,receipts=[];
 const store={async claimAccessibilityAudit(channel,date,limit){assert.equal(channel,CHANNEL);assert.equal(limit,4);if(!claimAvailable)return null;claimAvailable=false;return{channelId:channel,videoId,token:'fixture'};},async finishAccessibilityAudit(claim,evidence){receipts.push(evidence);return true;}};
 const youtube={ownedChannel:async()=>({id:CHANNEL}),videoMetadata:async()=>[{id:videoId,snippet:{channelId:CHANNEL},status:{privacyStatus:'public'}}],listAccessibilityCaptionTracks:async()=>{calls++;return[track('1','en')];}};
 const make=()=>createAccessibilityWorker({store,youtube,logger:{info(){}}});
 const r=await make().run();assert.equal(r.state,'observed');assert.equal(r.servingTracks,1);
 assert.equal(receipts[0].ccQuality,'unverified');
 assert.equal((await make().run()).state,'held_or_no_candidate');assert.equal(calls,1);
});
test('Hana never reads foreign or hidden captions, and records permission failure as blocked',async()=>{
 for(const type of ['foreign','private','denied']){
  let reads=0,saved;
  const store={claimAccessibilityAudit:async()=>({channelId:CHANNEL,videoId,token:'fixture'}),finishAccessibilityAudit:async(c,e)=>{saved=e;return true;}};
  const youtube={ownedChannel:async()=>({id:CHANNEL}),videoMetadata:async()=>[{id:videoId,snippet:{channelId:type==='foreign'?'other':CHANNEL},status:{privacyStatus:type==='private'?'private':'public'}}],listAccessibilityCaptionTracks:async()=>{reads++;throw Object.assign(Error('denied'),{status:403});}};
  const r=await createAccessibilityWorker({store,youtube}).run();
  assert.equal(reads,type==='denied'?1:0);assert.equal(r.state,type==='denied'?'blocked':'retry');assert.equal(saved.state,r.state);
 }
});
