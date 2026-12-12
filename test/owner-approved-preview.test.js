'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {approved,ownsClip,blockedDraft,publicReceipt}=require('../src/owner-approved-preview');
const at=Date.parse('2026-12-12T08:01:00Z');
const clip={id:'InnocentBrightMosquitoNotATK-S7RBJAdurl1Z1wes',broadcaster_id:'123',video_id:'456',duration:60,title:'Gameplay clip'};
test('approval is exact and expires with dated research',()=>{
 assert.equal(approved({},at),false);
 assert.equal(approved({AMAANA_APPROVED_PREVIEW_RUN:'owned-media-v148-dec12'},at-1),false);
 assert.equal(approved({AMAANA_APPROVED_PREVIEW_RUN:'true'},at),false);
 assert.equal(approved({AMAANA_APPROVED_PREVIEW_RUN:'owned-media-v148-dec12'},at),true);
 assert.equal(approved({AMAANA_APPROVED_PREVIEW_RUN:'owned-media-v148-dec12'},Date.parse('2026-12-19')),false);
});
test('reject changed source, test streams, exclusions and ambiguous uploads',()=>{
 assert.equal(ownsClip(clip,'123'),true);
 assert.equal(ownsClip(clip,'456'),false);
 assert.equal(ownsClip({...clip,id:'different'},'123'),false);
 assert.equal(ownsClip({...clip,title:'test clip'},'123'),false);
 assert.equal(blockedDraft([{vodId:'456',status:'excluded_by_owner'}],'456'),true);
 assert.equal(blockedDraft([{twitchClipId:clip.id,status:'clip_upload_uncertain'}],'456'),true);
 assert.equal(blockedDraft([{twitchClipId:'another',status:'clip_upload_uncertain'}],'456'),false);
});
test('only independent public readback on exact owned channel is accepted',()=>{
 const v={id:'12345678901',snippet:{channelId:'UC8C-RJ78JgAYHcNzptz2r7w'},status:{privacyStatus:'public'}};
 assert.equal(publicReceipt(v,v.id),true);
 assert.equal(publicReceipt({...v,status:{privacyStatus:'private'}},v.id),false);
 assert.equal(publicReceipt({...v,snippet:{channelId:'other'}},v.id),false);
});
