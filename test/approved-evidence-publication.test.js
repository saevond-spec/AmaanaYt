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
 assert.equal(consentActive(Date.parse('2026-12-12T14:00Z')),true);
 assert.equal(consentActive(Date.parse('2026-12-13T14:00Z')),false);
});
test('expired consent does not read the database or contact YouTube',async()=>{
 let reads=0;const job=createApprovedEvidencePublication({store:{getDraft:async()=>{reads++;}},now:()=>Date.parse('2026-12-13T14:00Z')});await job.run();assert.equal(reads,0);
});
