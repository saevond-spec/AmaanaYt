'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createPippin}=require('../src/pippin-publication-readback');
const ID='47053ed9-ec05-4f59-a68e-54c2e947090a',CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w',VID='abcdefghijk';
const draft={id:ID,ownerApprovedEvidenceHash:'47053ed9ec05cf59368e54c2e947090ab1cbfe66177c08aa8a24023bb090b80b',sourceType:'twitch_vod',discoverySource:'owner_approved_evidence_short',youtubeVideoId:VID,publicationStatus:'published',previewPublicReadback:true};
const video={id:VID,snippet:{channelId:CHANNEL},status:{privacyStatus:'public'}};
function fixture({d=draft,live=video,catalog=null,blocked=false,connected=true,changed=false}={}){
 let calls=0,claims=0,reads=0,report;
 const store={getDraft:async()=>{reads++;return changed&&reads>1?{...d,youtubeVideoId:'12345678901'}:d;},claimPippinDay:async()=>++claims===1,getSeoVideo:async id=>{assert.equal(id,VID);return catalog;},savePippinReport:async r=>{report=r;},getPippinReport:async()=>report};
 const youtube={isConnected:async()=>connected,getVideoVisibility:async id=>{assert.equal(id,VID);calls++;return live;}};
 const opts={store,youtube,clock:()=>Date.parse('2026-12-15T09:00:00Z'),quotaBlock:async()=>blocked?{}:null,callApi:async(_s,f)=>f(),logger:{}};
 return {opts,calls:()=>calls,claims:()=>claims,report:()=>report};
}
test('valid historical receipt can be independently read back after publication consent expires',async()=>{
 const f=fixture();const p=createPippin(f.opts);assert.equal((await p.run()).state,'public_verified');
 assert.equal(f.report().catalogState,'missing_catalog_record');assert.equal(f.report().publicVideoId,VID);
 assert.equal(f.report().automaticRetry,false);assert.equal(f.report().publication,false);
 assert.equal((await createPippin(f.opts).run()).state,'already_checked');assert.equal(f.calls(),1);
});
test('distinguish catalog visibility and ownership mismatch from current public readback',async()=>{
 for(const [catalog,state] of [[{source:{channelId:CHANNEL,privacyStatus:'private'}},'catalog_visibility_mismatch'],[{source:{channelId:'foreign'}},'catalog_channel_mismatch'],[{source:{channelId:CHANNEL,privacyStatus:'public'}},'catalog_date_missing'],[{source:{channelId:CHANNEL,privacyStatus:'public',publishedAt:'2026-12-14T00:00:00Z'}},'catalog_public_match']]){
  const f=fixture({catalog});await createPippin(f.opts).run();assert.equal(f.report().catalogState,state);
 }
});
test('missing, private, foreign or changed records are not current public proof',async()=>{
 for(const [live,state] of [[null,'video_not_returned'],[{...video,status:{privacyStatus:'private'}},'no_longer_public'],[{...video,snippet:{channelId:'foreign'}},'identity_mismatch']]){
  const f=fixture({live});assert.equal((await createPippin(f.opts).run()).state,state);assert.equal(f.report().publicVideoId,null);assert.equal(f.report().currentPublicVerified,false);
 }
 const f=fixture({changed:true});assert.equal((await createPippin(f.opts).run()).state,'receipt_changed');assert.equal(f.report().currentPublicVerified,false);
});
test('ambiguous, excluded, disconnected and quota held receipts never cause provider calls',async()=>{
 for(const options of [{d:{...draft,youtubeUploadIntentId:'uncertain'}},{d:{...draft,status:'excluded_by_owner'}},{d:{...draft,youtubeVideoId:null}},{blocked:true},{connected:false}]){
  const f=fixture(options);await createPippin(f.opts).run();assert.equal(f.calls(),0);assert.equal(f.claims(),0);
 }
});

test('missing provider record still yields independent catalog diagnostics without granting public status',async()=>{
 const f=fixture({live:null,catalog:{source:{channelId:CHANNEL,privacyStatus:'public',publishedAt:'2026-12-14T00:00:00Z'}}});
 await createPippin(f.opts).run();
 assert.equal(f.report().state,'video_not_returned');
 assert.equal(f.report().catalogState,'catalog_public_match');
 assert.equal(f.report().currentPublicVerified,false);
 assert.equal(f.report().publicVideoId,null);
 assert.equal(f.report().receiptVideoId,VID);
 assert.equal(f.report().readbackMethod,'minimal_snippet_status');
});
test('visibility API omits owner-only processing fields',()=>{
 const s=require('node:fs').readFileSync(require.resolve('../src/youtube'),'utf8');
 const start=s.indexOf('async function getVideoVisibility('),end=s.indexOf('\nasync function ',start+1);
 assert.ok(start>=0&&end>start);
 const method=s.slice(start,end);
 assert.match(method,/part:\['snippet','status'\]/);
 assert.doesNotMatch(method,/processingDetails|fileDetails|suggestions/);
});

test('local receipt audit runs under provider quota hold without claiming live verification',async()=>{
 const f=fixture({blocked:true,catalog:{source:{channelId:CHANNEL,privacyStatus:'public',publishedAt:'2026-12-14T00:00:00Z'}}});
 let local,claims=0;
 Object.assign(f.opts.store,{claimPippinLocalHour:async()=>++claims===1,savePippinLocalReport:async r=>{local=r;},getPippinLocalReport:async()=>local});
 const p=createPippin(f.opts);
 assert.equal((await p.run()).state,'quota_hold');
 assert.equal(local.catalogState,'catalog_public_match');
 assert.equal(local.liveVisibilityVerified,false);
 assert.equal(local.additionalYoutubeApiCalls,0);
 assert.equal(local.automaticRetry,false);
 assert.equal(f.calls(),0);assert.equal(f.claims(),0);
 assert.equal((await p.status()).localAudit.receiptVideoId,VID);
 assert.equal((await createPippin(f.opts).run()).state,'quota_hold');assert.equal(f.calls(),0);
});
test('local audit runs after daily provider admission is used, preserving prior live evidence',async()=>{
 const f=fixture({catalog:null});let local;
 const p=createPippin(f.opts);await p.run();
 const original=f.report();
 Object.assign(f.opts.store,{claimPippinLocalHour:async()=>true,savePippinLocalReport:async r=>{local=r;},getPippinLocalReport:async()=>local});
 const restarted=createPippin(f.opts);
 assert.equal((await restarted.run()).state,'already_checked');
 assert.equal(local.catalogState,'missing_catalog_record');
 assert.equal(local.liveVisibilityVerified,false);
 assert.deepEqual(f.report(),original);
 assert.equal(f.calls(),1);
});


test('Pippin local reserve preflight preserves daily live verification allowance and evidence',async()=>{
 const f=fixture();let clock=Date.parse('2026-12-16T07:55:00Z'),used=7000;
 f.opts.clock=()=>clock;
 f.opts.store.youtubeQuotaAttemptSummary=async date=>({date,scope:'application_attempts_only',methods:[{bucket:'general',estimatedUnits:used}]});
 const p=createPippin(f.opts);
 const held=await p.run();assert.equal(held.state,'local_quota_hold');
 assert.equal(held.retryAt,'2026-12-16T08:00:00.000Z');
 assert.equal(f.claims(),0);assert.equal(f.calls(),0);assert.equal(f.report(),undefined);
 clock+=300000;used=0;
 assert.equal((await p.run()).state,'public_verified');
 assert.equal(f.claims(),1);assert.equal(f.calls(),1);
});
test('unknown or invalid local accounting cannot consume the daily Pippin claim',async()=>{
 for(const value of [null,{date:'stale',scope:'application_attempts_only',methods:[]},{date:'2026-12-15',scope:'application_attempts_only',methods:[{bucket:'general',estimatedUnits:-1}]}]){
  const f=fixture();f.opts.store.youtubeQuotaAttemptSummary=async()=>value;
  assert.equal((await createPippin(f.opts).run()).state,'local_quota_unknown');
  assert.equal(f.claims(),0);assert.equal(f.calls(),0);
 }
});
