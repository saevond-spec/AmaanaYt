'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {execFileSync}=require('node:child_process'),ffmpeg=require('ffmpeg-static');
const {createThumbnailFromImage,createLumenVisionSample,inspectThumbnailSource}=require('../src/video');
const {creativePlan}=require('../src/thumbnail-creative-styles');
const {renderCreativeCandidates}=require('../src/lumen-creative-candidates');
const {adviseCreative,TARGET,validateVisualAdvice}=require('../src/lumen-gemma-advisor');
test('Lumen renders three real HD candidates with distinct hashes and tests bounded Gemma visual request',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-lumen-creative-'));
 try{
  const inputPath=path.join(dir,'source.png'),outputPath=path.join(dir,'output.jpg');
  execFileSync(ffmpeg,['-nostdin','-v','error','-y','-f','lavfi','-i','testsrc2=size=1280x720','-frames:v','1','-threads','1',inputPath],{timeout:20000});
  const signal=await inspectThumbnailSource(inputPath),source={channelId:TARGET,privacyStatus:'public',title:'ARC Raiders extraction',viewCount:1200};
  const videoId='abcdefghijk',plan=creativePlan(source,videoId);
  let requests=0,samples=0;
  const store={claimLumenGemma:async()=>({videoId,fingerprint:'lumen-v1:fixture'}),finishLumenGemma:async()=>true};
  const env={AMAANA_GEMMA_WORKERS:'true',AMAANA_GEMMA_API_KEY:'test-placeholder'};
  const makeImageSample=async()=>{samples++;return createLumenVisionSample(inputPath,path.join(dir,'vision.jpg'));};
  const fetchFn=async(url,req)=>{
   requests++;const parts=JSON.parse(req.body).contents[0].parts;
   assert.equal(parts.length,2);assert.equal(parts[1].inline_data.mime_type,'image/jpeg');
   const jpeg=Buffer.from(parts[1].inline_data.data,'base64');
   assert.ok(jpeg.length<=256*1024);
   assert.deepEqual(require('../src/thumbnail-output-verification').jpegGeometry(jpeg),{width:512,height:288});
   return {ok:true,json:async()=>({candidates:[{content:{parts:[{text:JSON.stringify({styleId:'scifi',placement:'top_left',subjectType:'environment'})}]}}]})};
  };
  const args={store,source,videoId,plan,signal,env,makeImageSample,fetchFn};
  const held=await adviseCreative({...args,source:{...source,privacyStatus:'private'}});
  assert.equal(held.modelAttempts,0);assert.equal(samples,0);
  const result=await adviseCreative(args);
  assert.equal(requests,1);assert.equal(samples,1);assert.equal(result.plan.gemmaAdvice.imageAnalyzed,true);
  assert.equal(result.plan.gemmaAdvice.subjectRecognitionVerified,false);
  const rendered=await renderCreativeCandidates({plan:result.plan,headline:'FINAL EXTRACTION',language:'en',sourceQuality:signal,inputPath,outputPath,renderThumbnail:createThumbnailFromImage});
  assert.equal(rendered.receipt.candidates.length,3);
  assert.deepEqual(rendered.receipt.candidates.map(c=>c.compositionId),['edge_gradient','floating_hook','image_only']);
  assert.equal(new Set(rendered.receipt.candidates.map(c=>c.sha256)).size,3);
  assert.ok(rendered.receipt.candidates.every(c=>c.width===1280&&c.height===720));
  assert.equal(rendered.receipt.abExperimentStarted,false);
  assert.equal(rendered.receipt.alternateImagesRetained,false);
  assert.equal((await fs.stat(outputPath)).isFile(),true);
  await assert.rejects(fs.stat(path.join(dir,'candidate-1.jpg')));
  assert.equal(validateVisualAdvice({styleId:'scifi',placement:'top_left',subjectType:'environment',overlay:'WIN'},plan.options),null);
  assert.equal(validateVisualAdvice({styleId:'scifi',placement:'center',subjectType:'environment'},plan.options),null);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('finished-image review ranks actual candidates and rejects weak or malformed scores',()=>{
 const {validateCandidateReview}=require('../src/lumen-gemma-advisor');
 const hashes=['a','b','c'].map(s=>s.repeat(64));
 const row=(index,n)=>({index,contrast:n,curiosity:n,focus:n,mobile:n,originality:n,sourceFaithful:10});
 const review=validateCandidateReview({ratings:[row(0,4),row(1,9),row(2,8)]},hashes);
 assert.equal(review.selectedIndex,1);
 assert.equal(review.ratings[1].sha256,hashes[1]);
 assert.equal(validateCandidateReview({ratings:[row(0,4),row(1,6),row(2,5)]},hashes).selectedIndex,null);
 assert.equal(validateCandidateReview({ratings:[row(0,9),row(0,9),row(2,9)]},hashes),null);
 assert.equal(validateCandidateReview({ratings:[row(0,11),row(1,9),row(2,9)]},hashes),null);
 assert.equal(review.marketPerformanceVerified,false);
});
test('reviewed candidates select the approved hash, and missing approval produces no upload file',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-reviewed-candidates-'));
 try{
  const inputPath=path.join(dir,'source.png'),outputPath=path.join(dir,'output.jpg');
  execFileSync(ffmpeg,['-nostdin','-v','error','-y','-f','lavfi','-i','testsrc2=size=1280x720','-frames:v','1','-threads','1',inputPath],{timeout:20000});
  const sourceQuality=await inspectThumbnailSource(inputPath);
  const plan=creativePlan({channelId:TARGET,privacyStatus:'public',title:'ARC Raiders extraction'},'abcdefghijk');
  const args={plan,headline:'FINAL EXTRACTION',language:'en',sourceQuality,inputPath,outputPath,renderThumbnail:createThumbnailFromImage};
  const held=await renderCreativeCandidates({...args,reviewCandidates:async()=>({state:'held',review:null})});
  assert.equal(held.approved,false);
  await assert.rejects(fs.stat(outputPath));
  const ok=await renderCreativeCandidates({...args,reviewCandidates:async(candidates)=>({state:'lumen_advice_ready',review:{selectedIndex:2,ratings:[{index:2,passed:true,sha256:candidates[2].sha256}]}})});
  assert.equal(ok.approved,true);
  assert.equal(ok.receipt.selectedIndex,2);
  assert.equal(require('node:crypto').createHash('sha256').update(await fs.readFile(outputPath)).digest('hex'),ok.receipt.candidates[2].sha256);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('creative overlay variants have distinct structure and image-only is fully transparent',()=>{
 const {creativeThumbnailOverlay}=require('../src/video');
 const opts={styleId:'scifi',placement:'top_left'};
 const gradient=creativeThumbnailOverlay('FINAL EXTRACTION',1280,720,{...opts,compositionId:'edge_gradient'});
 const floating=creativeThumbnailOverlay('FINAL EXTRACTION',1280,720,{...opts,compositionId:'floating_hook'});
 const clean=creativeThumbnailOverlay('FINAL EXTRACTION',1280,720,{...opts,compositionId:'image_only'});
 const cleanOther=creativeThumbnailOverlay('OTHER TEXT',1280,720,{...opts,compositionId:'image_only'});
 assert.notDeepEqual(gradient,floating);
 assert.notDeepEqual(floating,clean);
 assert.deepEqual(clean,cleanOther);
 assert.throws(()=>creativeThumbnailOverlay('FINAL EXTRACTION',1280,720,{...opts,compositionId:'unknown'}),/Unsupported creative composition/);
});

test('local screen refuses model spend and upload when all decoded candidates fail',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-screened-candidates-'));
 try{
  const inputPath=path.join(dir,'source.png'),outputPath=path.join(dir,'output.jpg');
  execFileSync(ffmpeg,['-nostdin','-v','error','-y','-f','lavfi','-i','testsrc2=size=1280x720','-frames:v','1','-threads','1',inputPath],{timeout:20000});
  const sourceQuality=await inspectThumbnailSource(inputPath);
  const plan=creativePlan({channelId:TARGET,privacyStatus:'public',title:'ARC Raiders extraction'},'abcdefghijk');
  let calls=0;
  const result=await renderCreativeCandidates({plan,headline:'FINAL EXTRACTION',language:'en',sourceQuality,inputPath,outputPath,renderThumbnail:createThumbnailFromImage,
   screenSample:async()=>Buffer.alloc(64*36*3,127),reviewCandidates:async()=>{calls++;throw Error('must not review');}});
  assert.equal(calls,0);assert.equal(result.approved,false);assert.equal(result.receipt.reviewState,'local_screen_held');
  await assert.rejects(fs.stat(outputPath));
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
