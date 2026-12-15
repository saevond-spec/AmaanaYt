const {test}=require('node:test');
const assert=require('node:assert/strict');
const {scanWindows,distributedPlan}=require('../src/youtube-shorts-selection');
const samples=(value)=>Array.from({length:39},(_,i)=>({time:(i+1)/2,change:value}));
test('long source scans three nonoverlapping windows within the same decode budget',()=>{
 for(const duration of [60.01,61,100,1200,21600]){
  const w=scanWindows(duration);
  assert.equal(w.length,3);assert.equal(w.reduce((n,x)=>n+x.length,0),60);
  assert.ok(w.every(x=>x.start>=0&&x.start+x.length<=duration));
  assert.ok(w.every((x,i)=>i===0||x.start>=w[i-1].start+w[i-1].length));
 }
});
test('strongest later action wins over a quiet opening',async()=>{
 const r=await distributedPlan({duration:600,sample:async(start)=>samples(start>500?.6:start>0?.2:.01)});
 assert.equal(r.start,580);assert.equal(r.length,20);assert.equal(r.scannedSeconds,60);
 assert.equal(r.semanticGameplayVerified,false);assert.equal(r.publication,false);
});
test('failed scan does not count as completed work',async()=>{
 const r=await distributedPlan({duration:600,sample:async(start)=>{if(start===0)throw Error('decode');return samples(.1)}});
 assert.equal(r.windowsScanned,2);assert.equal(r.scannedSeconds,40);
 assert.equal(r.windowsAttempted,3);
});
test('all long-source failures stop the preview rather than claim success',async()=>{
 await assert.rejects(distributedPlan({duration:600,sample:async()=>{throw Error('decode')}}),/No motion scan/);
});
test('short source may be offered as explicitly unscored if scan unavailable',async()=>{
 const r=await distributedPlan({duration:15,sample:async()=>[]});
 assert.equal(r.scannedSeconds,0);assert.equal(r.signal,'full_window_unscored');assert.equal(r.length,15);
});


test('rank the rendered 15-second window rather than truncate a longer winning segment',async()=>{
 const r=await distributedPlan({duration:600,maxLength:15,sample:async(start)=>
  Array.from({length:39},(_,i)=>({time:(i+1)/2,change:start===580&&i>=30?.9:.01}))});
 assert.equal(r.length,15);assert.equal(r.start,585);
 assert.equal(r.scannedSeconds,60);assert.equal(r.semanticGameplayVerified,false);
});
test('partial scans and duplicate timestamps cannot masquerade as completed coverage',async()=>{
 const r=await distributedPlan({duration:600,maxLength:15,sample:async(start)=>
  start===0?Array.from({length:39},()=>({time:.5,change:1})):start===290?samples(.1):samples(.2).slice(0,5)});
 assert.equal(r.windowsScanned,1);assert.equal(r.scannedSeconds,20);assert.equal(r.start,290);
});
test('rejects entirely incomplete long-source coverage',async()=>{
 await assert.rejects(distributedPlan({duration:600,maxLength:15,sample:async()=>samples(.9).slice(0,3)}),/No motion scan/);
});

test('Work rejected boat clip: continuous movement cannot certify entertainment',async()=>{
 // Synthetic motion fixture, not measured pixels from the rejected video.
 const r=await distributedPlan({duration:600,maxLength:15,sample:async start=>samples(start===0?.8:.1)});
 assert.equal(r.start,0);
 assert.equal(r.entertainmentVerified,false);
 assert.equal(r.creativeReviewRequired,true);
 assert.equal(r.selectionPurpose,'candidate_discovery_only');
 assert.equal(r.publication,false);
 assert.equal(r.reviewCandidates.length,3);
 assert.ok(r.reviewCandidates.every(c=>c.entertainmentVerified===false));
 assert.ok(r.reviewCandidates.every((c,i)=>r.reviewCandidates.slice(0,i).every(p=>c.end<=p.start||c.start>=p.end)));
 assert.equal(r.scannedSeconds,60);
});
test('unscored fallback cannot become a creative recommendation',async()=>{
 const r=await distributedPlan({duration:15,sample:async()=>[]});
 assert.equal(r.creativeReviewRequired,true);
 assert.equal(r.entertainmentVerified,false);
 assert.deepEqual(r.reviewCandidates,[]);
 assert.equal(r.publication,false);
});

test('a distinctive burst gets review priority over routine continuous movement',async()=>{
 const r=await distributedPlan({duration:600,maxLength:15,sample:async start=>
  start===290?samples(.1).map((s,i)=>({...s,change:i===15?.9:s.change})):samples(start===0?.8:.1)});
 assert.equal(r.start,0); // legacy unverified preview stays compatible
 assert.ok(r.reviewCandidates[0].start>=290&&r.reviewCandidates[0].end<=310);
 assert.ok(r.reviewCandidates[0].start<=298&&r.reviewCandidates[0].end>298);
 assert.ok(r.reviewCandidates[0].motionContrast>.7);
 assert.equal(r.reviewCandidates[0].entertainmentVerified,false);
 assert.equal(r.scannedSeconds,60);
});
