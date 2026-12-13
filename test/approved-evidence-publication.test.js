'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {sourceBlocked,publicReceipt,consentActive,createApprovedEvidencePublication}=require('../src/approved-evidence-publication');
const e={vodId:'123',plan:{clipId:'ClipId'},duration:13.01};
test('owner approved publication rejects duplicate or uncertain source and respects exclusions',()=>{
 assert.equal(sourceBlocked([],e),false);
 for(const d of [{vodId:'123',status:'excluded_by_owner'},{twitchClipId:'ClipId',status:'clip_upload_uncertain'},{twitchClipId:'ClipId',youtubeUploadIntentId:'x'},{twitchClipId:'ClipId',youtubeVideoId:'abcdefghijk',duration:13},{previewRenderSha256:'47053ed9ec05cf59368e54c2e947090ab1cbfe66177c08aa8a24023bb090b80b'}])assert.equal(sourceBlocked([d],e),true);
 assert.equal(sourceBlocked([{twitchClipId:'ClipId',youtubeVideoId:'abcdefghijk',duration:60}],e),false);
});
test('public receipt and consent are bounded to exact identity and window',()=>{
 const v={id:'abcdefghijk',snippet:{channelId:'UC8C-RJ78JgAYHcNzptz2r7w'},status:{privacyStatus:'public'}};
 assert.equal(publicReceipt(v,v.id),true);
 assert.equal(publicReceipt({...v,status:{privacyStatus:'private'}},v.id),false);
 assert.equal(publicReceipt({...v,snippet:{channelId:'other'}},v.id),false);
 assert.equal(publicReceipt(v,'differentid'),false);
 assert.equal(consentActive(Date.parse('2026-12-12T14:00Z')),false);
 const start=Date.parse('2026-12-13T18:02:01Z'),end=Date.parse('2026-12-14T18:02:01Z');
 for(const [t,expected] of [[start-1,false],[start,true],[start+1,true],[end-1,true],[end,false],[end+1,false]])assert.equal(consentActive(t),expected);
 assert.equal(consentActive(Date.parse('2026-12-13T14:00Z')),false);
});
test('expired consent does not read the database or contact YouTube',async()=>{
 let reads=0;const job=createApprovedEvidencePublication({store:{getDraft:async()=>{reads++;}},now:()=>Date.parse('2026-12-13T14:00Z')});await job.run();assert.equal(reads,0);
});

test('renewed consent does not bypass an uncertain existing receipt or expired window',async()=>{
 const id='47053ed9-ec05-4f59-a68e-54c2e947090a',hash='47053ed9ec05cf59368e54c2e947090ab1cbfe66177c08aa8a24023bb090b80b';
 let reads=0,previewReads=0;
 const store={getDraft:async()=>{reads++;return {id,ownerApprovedEvidenceHash:hash,sourceType:'twitch_vod',discoverySource:'owner_approved_evidence_short',youtubeUploadIntentId:'existing-uncertain-intent'};}};
 const preview={publicationEvidence:async()=>{previewReads++;throw Error('unexpected');}};
 const job=createApprovedEvidencePublication({store,preview,now:()=>Date.parse('2026-12-13T18:03:00Z'),logger:{info(){}}});
 await job.run();assert.equal(reads,1);assert.equal(previewReads,0);
 const expired=createApprovedEvidencePublication({store,preview,now:()=>Date.parse('2026-12-14T18:02:01Z'),logger:{info(){}}});
 await expired.run();assert.equal(reads,1);assert.equal(previewReads,0);
});

test('completed publication receipt gets a fresh identity and visibility check without writes',async()=>{
 const id='47053ed9-ec05-4f59-a68e-54c2e947090a',hash='47053ed9ec05cf59368e54c2e947090ab1cbfe66177c08aa8a24023bb090b80b';
 const videoId='abcdefghijk',channelId='UC8C-RJ78JgAYHcNzptz2r7w';
 for(const privacyStatus of ['public','private']){
  let reads=0;const events=[];
  const store={getDraft:async()=>({id,ownerApprovedEvidenceHash:hash,sourceType:'twitch_vod',discoverySource:'owner_approved_evidence_short',youtubeVideoId:videoId,publicationStatus:'published',previewPublicReadback:true}),updateDraft:async()=>{throw Error('unexpected mutation');}};
  const youtube={getVideo:async requested=>{reads++;assert.equal(requested,videoId);return {id:videoId,snippet:{channelId},status:{privacyStatus}};},uploadPrivate:async()=>{throw Error('unexpected upload');},publish:async()=>{throw Error('unexpected publish');}};
  const job=createApprovedEvidencePublication({store,youtube,now:()=>Date.parse('2026-12-13T18:03:00Z'),logger:{info:s=>events.push(JSON.parse(s))}});
  await job.run();await job.run();
  assert.equal(reads,1);assert.equal(events[0].state,'checking_receipt');
  assert.equal(events[1].state,privacyStatus==='public'?'public_verified':'published_receipt_no_longer_verified');
  if(privacyStatus==='public')assert.equal(events[1].existingReceipt,true);
  else {assert.equal(events[1].reason,'private');assert.equal(events[1].videoId,videoId);}
 }
});
test('receipt lookup failure reports its stage before any follow-up operations',async()=>{
 let reads=0;const events=[];
 const store={getDraft:async()=>{reads++;throw Object.assign(Error('lookup unavailable'),{status:503});}};
 const job=createApprovedEvidencePublication({store,now:()=>Date.parse('2026-12-13T18:03:00Z'),logger:{info:s=>events.push(JSON.parse(s))}});
 await job.run();assert.equal(reads,1);
 assert.deepEqual(events.map(e=>e.state),['checking_receipt','blocked']);
 assert.equal(events[1].stage,'receipt_lookup');assert.equal(events[1].httpStatus,503);
});

test('startup does not rerender a completed exact receipt but keeps incomplete previews available',async()=>{
 const base={id:'47053ed9-ec05-4f59-a68e-54c2e947090a',ownerApprovedEvidenceHash:'47053ed9ec05cf59368e54c2e947090ab1cbfe66177c08aa8a24023bb090b80b',sourceType:'twitch_vod',discoverySource:'owner_approved_evidence_short',youtubeVideoId:'abcdefghijk',publicationStatus:'published',previewPublicReadback:true};
 for(const [draft,expected] of [[base,0],[null,1],[{...base,previewPublicReadback:false},1],[{...base,ownerApprovedEvidenceHash:'other'},1],[{...base,youtubeVideoId:'invalid'},1]]){
  let renders=0;const events=[];
  const job=createApprovedEvidencePublication({store:{getDraft:async()=>draft},preview:{run:async()=>{renders++;}},logger:{info:s=>events.push(JSON.parse(s))}});
  await job.runStartupPreview();assert.equal(renders,expected);
  if(!expected)assert.equal(events[0].state,'startup_preview_skipped_completed_receipt');
 }
});
test('startup receipt lookup failure does not render blindly',async()=>{
 let renders=0;
 const job=createApprovedEvidencePublication({store:{getDraft:async()=>{throw Error('database unavailable');}},preview:{run:async()=>{renders++;}}});
 await assert.rejects(job.runStartupPreview(),/database unavailable/);assert.equal(renders,0);
});
