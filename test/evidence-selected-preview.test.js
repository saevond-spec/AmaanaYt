'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {sourceMatches,createEvidencePreview}=require('../src/evidence-selected-preview');
const {planDraft}=require('../src/evidence-first-edit-planner');
const d={id:'a',sourceType:'twitch_vod',discoverySource:'twitch_community_clip',twitchClipId:'clip',twitchBroadcasterId:'123',twitchEditorId:'123',vodId:'456',duration:30,visualGameplayVerification:{verified:true,totalFrames:5,activeGameplayFrames:5,confidence:.95,evidence:['a','b','c','d','e'],media:{durationSeconds:30},eventMarkers:[{eventType:'clutch',frameIndex:2,offsetSeconds:15,confidence:.95,evidence:'Visible player escape event'}]}};
const clip={id:'clip',broadcaster_id:'123',video_id:'456',duration:30,title:'Actual gameplay'};
test('selected preview requires exact owned clip identity, valid plan and no exclusion',()=>{
 const p=planDraft(d);assert.ok(p);
 for(let mask=0;mask<64;mask++){
  const row={...d,twitchEditorId:mask&1?'999':'123'};
  const c={...clip,id:mask&2?'other':'clip',broadcaster_id:mask&4?'999':'123',video_id:mask&8?'999':'456',duration:mask&16?31:30};
  const drafts=mask&32?[row,{vodId:'456',status:'excluded_by_owner'}]:[row];
  assert.equal(sourceMatches(row,p,c,'123',drafts),mask===0);
 }
 assert.equal(sourceMatches(d,p,{...clip,video_id:''},'123',[d]),true);
 assert.equal(sourceMatches(d,{...p,start:0},clip,'123',[d]),false);
});
test('disabled and empty inventory never download or render media',async()=>{
 let reads=0,downloads=0;const opts={root:'/tmp',store:{listDrafts:async()=>{reads++;return [];}},twitch:{downloadClip:async()=>{downloads++;}},logger:{info(){}}};
 await createEvidencePreview({...opts,env:{}}).run();assert.equal(reads,0);
 const worker=createEvidencePreview({...opts,env:{AMAANA_EVIDENCE_EDIT_PLANNER:'true'}});await worker.run();await worker.run();assert.equal(reads,1);assert.equal(downloads,0);
});
