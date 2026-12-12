'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {resolveBenchmarkSource}=require('../src/benchmark-source-identity');
const id='InnocentBrightMosquitoNotATK-S7RBJAdurl1Z1wes';
const clip={id,broadcaster_id:'123',duration:60,title:'Gameplay',video_id:''};
const d={twitchClipId:id,twitchBroadcasterId:'123',vodId:'456',visualGameplayVerification:{verified:true}};
test('expired Twitch archive ID is recoverable only from verified original receipt',()=>{
 assert.deepEqual(resolveBenchmarkSource(clip,'123',[d]),{ok:true,vodId:'456',proof:'stored_verified_clip_receipt'});
 assert.equal(resolveBenchmarkSource(clip,'123',[]).reason,'archive_receipt_missing');
 assert.equal(resolveBenchmarkSource(clip,'999',[d]).reason,'clip_owner_mismatch');
 assert.equal(resolveBenchmarkSource({...clip,video_id:'789'},'123',[d]).reason,'conflicting_archive_receipts');
 assert.equal(resolveBenchmarkSource(clip,'123',[d,{...d,vodId:'789'}]).reason,'conflicting_archive_receipts');
});
test('source exclusion and test title remain absolute',()=>{
 assert.equal(resolveBenchmarkSource(clip,'123',[d,{vodId:'456',status:'excluded_by_owner'}]).reason,'archive_excluded');
 assert.equal(resolveBenchmarkSource({...clip,title:'test clip'},'123',[d]).reason,'test_clip_excluded');
 assert.equal(resolveBenchmarkSource(clip,'123',[d],[{id:'456',user_id:'999',title:'Gameplay'}]).reason,'archive_owner_or_title_rejected');
});
