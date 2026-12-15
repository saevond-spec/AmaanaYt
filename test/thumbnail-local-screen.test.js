'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {screenCandidates}=require('../src/thumbnail-local-screen');
const pattern=(shift=0)=>Buffer.from(Array.from({length:64*36*3},(_,i)=>{const p=Math.floor(i/3);return ((Math.floor(p/64)+p%64+shift)%8)*28+20;}));
test('flat, unchanged and clipped images do not qualify for model review',()=>{
 const src=pattern();
 const out=screenCandidates(src,[Buffer.alloc(src.length,127),src,Buffer.alloc(src.length,255)]);
 assert.equal(out.reviewEligible,false);
 assert.deepEqual(out.ratings.map(r=>r.passed),[false,false,false]);
 assert.ok(out.ratings[1].reasons.includes('near_unchanged'));
 assert.equal(out.publicationAuthorized,false);
});
test('distinct nonblank edits qualify for review, never publication',()=>{
 const out=screenCandidates(pattern(),[pattern(1),pattern(2),pattern(3)]);
 assert.equal(out.reviewEligible,true);
 assert.ok(out.ratings.every(r=>r.passed));
 assert.equal(out.visualQualityVerified,false);
 assert.equal(out.publicationAuthorized,false);
 assert.throws(()=>screenCandidates(pattern(),[Buffer.alloc(1),pattern(),pattern()]));
});
test('1000 synthetic candidate sets distinguish measurable defects from review eligibility',()=>{
 let eligible=0,held=0;
 for(let i=0;i<1000;i++){
  const src=pattern(i%8);
  const images=i<400?[pattern((i+1)%8),pattern((i+2)%8),pattern((i+3)%8)]:[src,Buffer.alloc(src.length,0),Buffer.alloc(src.length,255)];
  const r=screenCandidates(src,images);
  if(r.reviewEligible)eligible++;else held++;
 }
 assert.equal(eligible,400);assert.equal(held,600);
});


test('a failed alternative cannot make a single valid thumbnail comparison eligible',()=>{
 const src=pattern(),out=screenCandidates(src,[pattern(1),Buffer.alloc(src.length,0),Buffer.alloc(src.length,255)]);
 assert.equal(out.ratings[0].passed,true);
 assert.equal(out.ratings[0].comparisonEligible,false);
 assert.equal(out.reviewEligible,false);
});
test('visually duplicate valid candidates cannot borrow diversity from failed candidates',()=>{
 const src=pattern(),out=screenCandidates(src,[pattern(1),pattern(1),Buffer.alloc(src.length,255)]);
 assert.equal(out.reviewEligible,false);
 assert.ok(out.ratings.every(r=>!r.comparisonEligible));
});
test('two distinct valid edits qualify even when the third is defective',()=>{
 const src=pattern(),out=screenCandidates(src,[pattern(1),pattern(2),Buffer.alloc(src.length,255)]);
 assert.equal(out.reviewEligible,true);
 assert.deepEqual(out.ratings.map(r=>r.comparisonEligible),[true,true,false]);
 assert.deepEqual(out.ratings[0].distinctPassedPeers,[1]);
});
