'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {CHANNEL,VERSION,prepare,runLocalPreparation}=require('../src/local-worker-preparation');
const row=(id='abcdefghijk',title='GTA 6',description='')=>({videoId:id,fingerprint:'a'.repeat(32),source:{channelId:CHANNEL,privacyStatus:'public',title,description,localizationObservation:{jaLocalization:'not_returned'}}});
test('exact game supports a real Japanese draft and canonical playlist plan',()=>{
 const p=prepare(row());assert.equal(p.grove.canonicalGame,'GTA 6');assert.equal(p.grove.membershipVerified,false);
 assert.equal(p.sakura.state,'draft_ready');assert.equal(p.sakura.draft.title,'グランド・セフト・オートVI');
 assert.equal(p.automaticPublication,false);assert.equal(p.additionalYoutubeApiCalls,0);
});
test('unknown descriptions, ambiguous games, foreign and private rows fail closed',()=>{
 const p=prepare(row('abcdefghijk','GTA 6','An original gameplay description.'));
 assert.equal(p.sakura.state,'title_only_candidate');assert.equal(p.sakura.descriptionRequired,true);
 assert.equal(prepare(row('abcdefghijk','GTA 6 and Fortnite')).grove.state,'needs_game_evidence');
 for(const patch of [{channelId:'foreign'},{privacyStatus:'private'}]){
  const r=row();Object.assign(r.source,patch);assert.equal(prepare(r),null);
 }
 const r=row();r.source.localizationObservation={jaLocalization:'present'};assert.equal(prepare(r).sakura.state,'already_observed_in_cache');
});
test('cached caption parsing never claims original timing or semantic verification',()=>{
 const r=row();r.caption={state:'draft_ready',timingVerified:true,srt:'1\n00:00:01,000 --> 00:00:02,000\nこんにちは',sourceLanguage:'en',targetLanguage:'ja'};
 const p=prepare(r);assert.equal(p.hana.cueCount,1);assert.equal(p.hana.originalTimingRechecked,false);assert.equal(p.hana.semanticQuality,'unverified');
 r.caption.srt='invalid';assert.equal(prepare(r).hana.state,'cached_caption_invalid');
});
test('1000 cached records, bounded work, restart deduplication, no YouTube client',async()=>{
 const catalog=Array.from({length:1000},(_,i)=>row(String(i).padStart(11,'0')));
 const receipts=new Map();let writes=0;
 const store={listLocalWorkerPreparation:async(ch,v,limit)=>{assert.equal(ch,CHANNEL);assert.equal(v,VERSION);return catalog.filter(r=>!receipts.has(r.videoId)).slice(0,limit);},
 saveLocalWorkerPreparation:async(ch,v,batch)=>{assert.equal(ch,CHANNEL);assert.equal(v,VERSION);assert.ok(batch.length<=25);for(const r of batch){assert.equal(r.result.automaticPublication,false);assert.equal(r.result.additionalYoutubeApiCalls,0);assert.ok(!receipts.has(r.videoId));receipts.set(r.videoId,r.result);writes++;}return batch.map(r=>r.videoId);}};
 for(let i=0;i<40;i++){const r=await runLocalPreparation({store});assert.equal(r.saved,25);assert.equal(r.grovePlans,25);assert.equal(r.sakuraDrafts,25);}
 assert.equal(writes,1000);assert.equal((await runLocalPreparation({store})).saved,0);
 assert.equal((await runLocalPreparation({store,canWork:()=>false})).state,'deferred');
});
test('stream state changing before persistence prevents writes',async()=>{
 let checks=0;const store={listLocalWorkerPreparation:async()=>[row()],saveLocalWorkerPreparation:async()=>assert.fail('must not save')};
 const report=await runLocalPreparation({store,canWork:()=>++checks<3});assert.equal(report.saved,0);
});
