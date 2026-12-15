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

test('Lumen reservation uses the same lock and rolling budget as existing Gemma jobs',async t=>{
 const store=require('../src/store'),oldConnect=store.pool.connect,oldQuery=store.pool.query;
 const statements=[];
 let budget={used:2,cooling:0,lumen_used:0};
 store.pool.query=async()=>({rows:[],rowCount:0});
 store.pool.connect=async()=>({release(){},async query(sql,params){
  statements.push({sql,params});
  if(sql.includes(' AS lumen_used'))return {rows:[budget]};
  if(sql.includes('INSERT INTO amaana_offline_gemma_jobs'))return {rows:[{videoId,fingerprint:'lumen-v1:'+'a'.repeat(32)}],rowCount:1};
  return {rows:[],rowCount:0};
 }});
 t.after(()=>{store.pool.connect=oldConnect;store.pool.query=oldQuery;});
 const item=candidate(source,videoId,plan,signal);
 assert.equal(await store.claimLumenGemma(item,TARGET,2),null);
 budget={used:2,cooling:0,lumen_used:2};assert.equal(await store.claimLumenGemma(item,TARGET,2),null);
 budget={used:0,cooling:1,lumen_used:0};assert.equal(await store.claimLumenGemma(item,TARGET,2),null);
 assert.equal(statements.filter(x=>x.sql.includes('INSERT INTO amaana_offline_gemma_jobs')).length,0);
 budget={used:1,cooling:0,lumen_used:1};assert.equal((await store.claimLumenGemma(item,TARGET,2)).videoId,videoId);
 budget={used:1,cooling:0,lumen_used:0};assert.equal((await store.claimLumenGemma(item,TARGET,2)).videoId,videoId);
 const insert=statements.find(x=>x.sql.includes('INSERT INTO amaana_offline_gemma_jobs'));
 assert.match(insert.sql,/p\.source->>'privacyStatus'='public'/);
 assert.ok(insert.sql.includes('$4::text||md5'));
 assert.match(insert.sql,/\^\[0-9\]\{1,16\}\$/);
 assert.ok(statements.some(x=>x.sql.includes('amaana-gemma-v1:')));
 assert.deepEqual(insert.params,[TARGET,videoId,source.title,'lumen-v1:']);
 await store.claimLumenGemma({...item,reviewVersion:'finished-image-v2'},TARGET,2);
 assert.deepEqual(statements.filter(x=>x.sql.includes('INSERT INTO amaana_offline_gemma_jobs')).at(-1).params,[TARGET,videoId,source.title,'lumen-v2:']);
 assert.equal(await store.claimLumenGemma(item,'foreign',2),null);
});

test('finished-image admission distinguishes deferred quota from an existing claim',async t=>{
 const store=require('../src/store'),oldQuery=store.pool.query;
 let eligible=true,claimed=false;
 store.pool.query=async(sql)=>sql.includes(' AS claimed')?{rows:eligible?[{claimed}]:[],rowCount:eligible?1:0}:{rows:[],rowCount:0};
 t.after(()=>{store.pool.query=oldQuery;});
 const item=candidate(source,videoId,plan,signal);
 assert.equal(await store.lumenReviewClaimState(item,TARGET),'review_budget_deferred');
 claimed=true;
 assert.equal(await store.lumenReviewClaimState(item,TARGET),'review_already_claimed');
 eligible=false;
 assert.equal(await store.lumenReviewClaimState(item,TARGET),'review_unavailable');
 assert.equal(await store.lumenReviewClaimState(item,'foreign'),'review_unavailable');
});

test('read-only render admission refuses exhausted, claimed or unknown budget without reserving a model attempt',async t=>{
 const store=require('../src/store'),oldQuery=store.pool.query;
 let row={claimed:false,blocked:false};const statements=[];
 store.pool.query=async(sql,params)=>{
  if(!sql.includes(' AS blocked'))return {rows:[],rowCount:0};
  statements.push({sql,params});return {rows:row?[row]:[],rowCount:row?1:0};
 };
 t.after(()=>{store.pool.query=oldQuery;});
 const item=candidate(source,videoId,plan,signal);
 assert.equal(await store.lumenRenderAdmission(item,TARGET),'render_eligible');
 row={claimed:false,blocked:true};assert.equal(await store.lumenRenderAdmission(item,TARGET),'review_budget_deferred');
 row={claimed:true,blocked:false};assert.equal(await store.lumenRenderAdmission(item,TARGET),'review_already_claimed');
 row=null;assert.equal(await store.lumenRenderAdmission(item,TARGET),'review_unavailable');
 assert.equal(await store.lumenRenderAdmission(item,'foreign'),'review_unavailable');
 assert.equal(statements.length,4);
 assert.ok(statements.every(s=>/^SELECT/.test(s.sql)&&!s.sql.includes('INSERT INTO')));
 assert.deepEqual(statements[0].params,[TARGET,videoId,source.title]);
});

test('production review coverage counts only scoped durable finished-image receipts',async t=>{
 const store=require('../src/store'),oldQuery=store.pool.query;
 t.after(()=>{store.pool.query=oldQuery;});
 const counts={sharedAttempts24h:2,creativeAttempts24h:1,completedAcceptedReviews:1,completedHeldReviews:3,providerFailures:2,unresolvedClaims:0};
 store.pool.query=async(sql,params)=>{
  if(sql.includes('AS "completedAcceptedReviews"')){
   assert.deepEqual(params,[TARGET]);assert.match(sql,/finished_at IS NOT NULL/);
   assert.match(sql,/bounded_model_finished_image_review_v1/);
   assert.match(sql,/jsonb_typeof/);return {rows:[counts]};
  }
  return {rows:[],rowCount:0};
 };
 assert.deepEqual(await store.lumenReviewCoverage(TARGET),{...counts,scope:'durable_creative_review_receipts',publicationVerified:false});
 await assert.rejects(store.lumenReviewCoverage('foreign'));
});
