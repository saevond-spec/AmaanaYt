'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {PROFILE,planMemeEdit}=require('../src/reference-meme-edit-profile');
const scene={verified:true,confidence:.94,kind:'awkward_interaction',start:1,interaction:7,returnEnd:9,setupEvidence:'Player approaches a vehicle',interactionEvidence:'Character stops directly beside player',payoffEvidence:'Both characters pause face to face'};
const asset=(kind,duration)=>({kind,duration,rightsVerified:true,contentVerified:true,retrievalVerified:true,sha256:'a'.repeat(64),license:'CC0-1.0',source:'https://example.com/asset',attribution:'Example fixture only'});
test('combat evidence alone cannot authorize reaction editing',()=>{
 assert.equal(planMemeEdit({duration:20,scene:{...scene,kind:'fight'}}).reason,'no_verified_comedic_interaction');
 assert.equal(planMemeEdit({duration:20,scene:{...scene,payoffEvidence:''}}).state,'held');
 assert.equal(planMemeEdit({duration:20,scene}).reason,'reaction_or_sting_not_verified');
 assert.equal(PROFILE.referenceMediaReuse,false);
});
test('timeline preserves event context with two exact sting cues and no publication',()=>{
 const p=planMemeEdit({duration:20,scene,reaction:asset('reaction_video',4),sting:asset('suspense_sting',2),hook:'Awkward timing'});
 assert.equal(p.state,'review_plan');assert.deepEqual(p.stingCueSeconds,[6,9.5]);assert.equal(p.duration,12);
 assert.equal(p.publication,false);assert.equal(p.rendered,false);assert.equal(p.reviewRequired,true);
});
test('unretrieved or unlicensed assets fail closed',()=>{
 assert.equal(planMemeEdit({duration:20,scene,reaction:{...asset('reaction_video',4),retrievalVerified:false},sting:asset('suspense_sting',2)}).state,'held');
 assert.equal(planMemeEdit({duration:20,scene,reaction:{...asset('reaction_video',4),license:'unknown'},sting:asset('suspense_sting',2)}).state,'held');
});
