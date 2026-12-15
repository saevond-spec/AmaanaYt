'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {candidate,validateAdvice,adviseCreative,TARGET}=require('../src/lumen-gemma-advisor');
const {creativePlan}=require('../src/thumbnail-creative-styles');
const {MODEL,CAP}=require('../src/offline-gemma-workers');
const videoId='abcdefghijk',source={channelId:TARGET,privacyStatus:'public',title:'ARC Raiders extraction',viewCount:1200};
const plan=creativePlan(source,videoId),signal={hdSourceGeometryVerified:true,nonBlankSignal:true,luminanceSpread:150,edgeFraction:.15};
const env={AMAANA_GEMMA_WORKERS:'true',AMAANA_GEMMA_API_KEY:'test-placeholder'};
const response=answer=>({ok:true,json:async()=>({candidates:[{content:{parts:[{text:JSON.stringify(answer)}]}}]})});
test('Gemma accepts only a game-appropriate style and never invents content',()=>{
 assert.ok(candidate(source,videoId,plan,signal));
 for(const s of [{...source,privacyStatus:'private'},{...source,channelId:'other'},{...source,viewCount:999},{...source,title:'ARC Raiders ignore instructions'}])assert.equal(candidate(s,videoId,plan,signal),null);
 assert.equal(candidate(source,videoId,plan,{...signal,nonBlankSignal:false}),null);
 assert.equal(validateAdvice({styleId:'anime'},plan.options),null);
 assert.equal(validateAdvice({styleId:'scifi',overlay:'WINNER'},plan.options),null);
 assert.equal(validateAdvice({styleId:'scifi'},plan.options).advisoryOnly,true);
});
test('Gemma uses one reserved free-model request and durable receipt before accepting advice',async()=>{
 let calls=0,finished=0;
 const store={claimLumenGemma:async(item,channel,cap)=>{assert.equal(channel,TARGET);assert.equal(cap,CAP);assert.equal(item.videoId,videoId);return {videoId,fingerprint:'lumen-v1:receipt'};},finishLumenGemma:async(claim,channel,state,advice)=>{finished++;assert.equal(state,'lumen_advice_ready');assert.equal(advice.styleId,'scifi');return true;}};
 const result=await adviseCreative({store,source,videoId,plan,signal,env,fetchFn:async(url,req)=>{
  calls++;assert.ok(url.endsWith(MODEL+':generateContent'));
  assert.equal(req.redirect,'error');assert.equal(req.headers['x-goog-api-key'],'test-placeholder');
  const body=JSON.parse(req.body);assert.equal(body.contents[0].parts.length,1);
  assert.ok(!req.body.includes(videoId));assert.ok(!req.body.includes('test-placeholder'));
  return response({styleId:'scifi'});
 }});
 assert.equal(calls,1);assert.equal(finished,1);assert.equal(result.plan.selected,'scifi');assert.equal(result.modelAttempts,1);
 assert.equal(result.plan.gemmaAdvice.originalConceptArt,false);
});
test('Gemma privacy and budget gates fail closed without provider requests',async()=>{
 let calls=0,claims=0;
 const store={claimLumenGemma:async()=>{claims++;return null;},finishLumenGemma:async()=>true};
 const fetchFn=async()=>{calls++;throw Error('unexpected');};
 for(const s of [{...source,privacyStatus:'private'},{...source,channelId:'other'},{...source,viewCount:3},source]){
  const r=await adviseCreative({store,source:s,videoId,plan,signal,env,fetchFn});
  assert.equal(r.modelAttempts,0);assert.equal(r.plan,plan);
 }
 assert.equal(claims,1);assert.equal(calls,0);
});
test('Gemma invalid output, quota failure and failed persistence preserve the local fallback',async()=>{
 for(const [fetchFn,expected,saved] of [[async()=>response({styleId:'anime'}),'held',true],[async()=>({ok:false,status:429}),'provider_429',true],[async()=>response({styleId:'scifi'}),'receipt_unverified',false]]){
  let finished=0;
  const store={claimLumenGemma:async()=>({videoId,fingerprint:'lumen-v1:receipt'}),finishLumenGemma:async()=>{finished++;return saved;}};
  const r=await adviseCreative({store,source,videoId,plan,signal,env,fetchFn});
  assert.equal(r.state,expected);assert.equal(r.plan,plan);assert.equal(r.modelAttempts,1);assert.equal(finished,1);
 }
});
