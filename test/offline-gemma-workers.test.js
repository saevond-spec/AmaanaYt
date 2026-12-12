'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {evidenceWorker,criticalEvidence,verificationWorker,gemmaWorker,createCooperativeWorkers,MODEL}=require('../src/offline-gemma-workers');
const source={privacyStatus:'public',title:'Fortnite Battle Royale Ranked Match',description:'Original description',tags:['Fortnite']};
const key='fixture-only';
test('evidence and verifier preserve title and description and reject invented keywords',()=>{
 const evidence=evidenceWorker(source);
 assert.ok(evidence.allowed.includes('Fortnite Battle Royale'));
 assert.equal(evidenceWorker({...source,privacyStatus:'private'}),null);
 assert.equal(verificationWorker(evidence,{tags:['GTA 6 release confirmed']},source),null);
 const result=verificationWorker(evidence,{tags:['Fortnite Battle Royale']},source);
 assert.equal(result.title,source.title);assert.equal(result.description,source.description);
 assert.ok(result.tags.includes('Fortnite Battle Royale'));assert.equal(result.automaticPublication,false);
});
test('Gemma uses fixed free model, sends only evidence, parses JSON response',async()=>{
 const r=await gemmaWorker(evidenceWorker(source),{key,fetchFn:async(url,opts)=>{
 assert.equal(url,'https://generativelanguage.googleapis.com/v1beta/models/'+MODEL+':generateContent');
 assert.equal(opts.headers['x-goog-api-key'],key);assert.equal(opts.redirect,'error');
 assert.ok(!opts.body.includes(source.description));assert.ok(!opts.body.includes(key));
 return {ok:true,json:async()=>({candidates:[{content:{parts:[{text:'{"tags":["Fortnite Battle Royale"]}'}]}}]})};
 }});assert.deepEqual(r.tags,['Fortnite Battle Royale']);
});
function fixture({block=false,fail=false,offline=true}={}){
 const actions=[],item={videoId:'owned',fingerprint:'f',source:{...source,title:'Fortnite Battle Royale Ranked Match Gameplay Highlights',viewCount:2500,tags:['Fortnite Battle','Royale Ranked','Match Gameplay','Highlights']}};
 const store={nextGemmaCandidate:async()=>item,claimGemmaCandidate:async(_i,_c,cap,attempt)=>{actions.push('claim');assert.equal(cap,2);assert.equal(attempt,true);return !block;},
 finishGemmaCandidate:async(_i,_c,state,draft)=>{actions.push(state);if(state==='verified_draft')assert.ok(draft.tags.includes('Fortnite Battle Royale'));return true;}};
 const w=createCooperativeWorkers({store,env:{AMAANA_GEMMA_WORKERS:'true',AMAANA_GEMMA_API_KEY:key},fetchFn:async()=>{actions.push('gemma');return fail?{ok:false,status:429}:{ok:true,json:async()=>({candidates:[{content:{parts:[{text:'{"tags":["Fortnite Battle Royale"]}'}]}}]})};}});
 return {actions,run:()=>w.run('owned-channel',()=>offline)};
}
test('three cooperative stages hand off once and store verified draft',async()=>{
 const f=fixture(),r=await f.run();assert.deepEqual(f.actions,['claim','gemma','verified_draft']);assert.equal(r.verifiedDrafts,1);
});
test('quota denial, provider throttling and live stream do not cause fallback calls',async()=>{
 let f=fixture({block:true});assert.equal((await f.run()).state,'budget_or_claim_blocked');assert.deepEqual(f.actions,['claim']);
 f=fixture({fail:true});assert.equal((await f.run()).state,'provider_429');assert.deepEqual(f.actions,['claim','gemma','provider_429']);
 f=fixture({offline:false});assert.equal((await f.run()).state,'stream_state_changed');assert.deepEqual(f.actions,[]);
});

test('Gemma is reserved for high impact ambiguity and not used for ordinary cleanup',async()=>{
 assert.equal(criticalEvidence(source),null);
 assert.equal(criticalEvidence({...source,viewCount:999}),null);
 const complex={...source,title:'Fortnite Battle Royale Ranked Match Gameplay Highlights',viewCount:2500,tags:['Fortnite Battle','Royale Ranked','Match Gameplay','Highlights']};
 assert.ok(criticalEvidence(complex).allowed.length>=6);
 const actions=[];
 const w=createCooperativeWorkers({env:{AMAANA_GEMMA_WORKERS:'true',AMAANA_GEMMA_API_KEY:key},store:{
 nextGemmaCandidate:async()=>({videoId:'ordinary',fingerprint:'f',source}),
 claimGemmaCandidate:async(_i,_c,cap,attempt)=>{assert.equal(cap,2);assert.equal(attempt,false);return true;},
 finishGemmaCandidate:async()=>true},fetchFn:async()=>{actions.push('gemma');throw Error('must not call');}});
 const r=await w.run('owned-channel',()=>true);
 assert.equal(r.state,'not_critical_local_hold');assert.equal(r.modelAttempts,0);assert.equal(actions.length,0);
});
