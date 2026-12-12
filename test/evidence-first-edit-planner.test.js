'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {planDraft,planInventory}=require('../src/evidence-first-edit-planner');
const d={id:'a',sourceType:'twitch_vod',discoverySource:'twitch_community_clip',twitchClipId:'clip',twitchBroadcasterId:'123',twitchEditorId:'123',vodId:'456',duration:30,visualGameplayVerification:{verified:true,totalFrames:5,activeGameplayFrames:5,confidence:.95,evidence:['a','b','c','d','e'],media:{durationSeconds:30},eventMarkers:[{eventType:'clutch',frameIndex:2,offsetSeconds:15,confidence:.95,evidence:'Visible player escape event'}]}};
test('event plan retains context and aftermath without asserting narrative or publishing',()=>{
 const p=planDraft(d);assert.ok(p);assert.equal(p.start,5);assert.equal(p.end,20);assert.equal(p.audio,'preserve_original');assert.equal(p.storyOutcomeVerified,false);assert.equal(p.autoPublishEligible,false);assert.equal(p.reviewRequired,true);
});
test('reject arbitrary footage, mismatched media, unverified event, and missing context',()=>{
 const withMarker=m=>({...d,visualGameplayVerification:{...d.visualGameplayVerification,eventMarkers:[{...d.visualGameplayVerification.eventMarkers[0],...m}]}});
 assert.equal(planDraft(withMarker({offsetSeconds:2})),null);
 assert.equal(planDraft(withMarker({confidence:.5})),null);
 assert.equal(planDraft({...d,visualGameplayVerification:{...d.visualGameplayVerification,media:null}}),null);
 assert.equal(planDraft({...d,discoverySource:'twitch_auto_marker'}),null);
 assert.equal(planDraft({...d,status:'excluded_by_owner'}),null);
 assert.equal(planInventory([d,{vodId:'456',status:'excluded_by_owner'}]).verifiedEventCandidates,0);
 assert.equal(planInventory([d,{...d,id:'b'}]).verifiedEventCandidates,1);
});
