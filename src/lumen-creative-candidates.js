'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {verifyThumbnailOutput}=require('./thumbnail-output-verification');
const {styleRecipe}=require('./thumbnail-creative-styles');
// Bounded candidate renders, not live A/B tests or verified audience results.
async function renderCreativeCandidates({plan,headline,language,sourceQuality,inputPath,outputPath,renderThumbnail,renderJapanese,reviewCandidates=null,screenSample=null}){
 const options=plan?.options;
 if(!Array.isArray(options)||options.length!==3||new Set(options).size!==3||
  !options.every(id=>styleRecipe(id))||!options.includes(plan.selected)||!sourceQuality?.hdSourceGeometryVerified)throw Error('Invalid creative candidate plan');
 const local=sourceQuality.composition?.placement==='top_left'?'top_left':'bottom_left';
 const composition=sourceQuality.composition;
 const decisive=composition&&Math.abs(composition.upper?.clutter-composition.lower?.clutter)>=.10;
 const suggested=plan.gemmaAdvice?.placement;
 const primary=!decisive&&['top_left','bottom_left'].includes(suggested)?suggested:local;
 const variants=[plan.selected,...options.filter(id=>id!==plan.selected)];
 const receipts=[],files=[],qualities=[];
 try{
  for(let i=0;i<variants.length;i++){
   const styleId=variants[i],placement=i===1?(primary==='top_left'?'bottom_left':'top_left'):primary;
   const compositionId=language==='ja'?'localized_panel':['edge_gradient','floating_hook','image_only'][i];
   const file=path.join(path.dirname(outputPath),'candidate-'+i+'.jpg');
   files.push(file);
   const quality=language==='ja'?await renderJapanese(inputPath,file,{headline,styleId,placement}):
    await renderThumbnail(inputPath,file,{headline,styleId,placement,maxWidth:1280,compositionId});
   const bytes=await fs.readFile(file),q=verifyThumbnailOutput(bytes);
   if(q.width!==1280||q.height!==720)throw Error('Creative candidate must preserve HD geometry');
   if(language==='ja'&&(!quality?.decoded||!Number.isSafeInteger(quality.lightPixels)||quality.lightPixels<100))throw Error('Invalid Japanese candidate');
   const sha256=crypto.createHash('sha256').update(bytes).digest('hex');
   if(receipts.some(r=>r.sha256===sha256))throw Error('Duplicate creative candidate');
   receipts.push({styleId,placement,compositionId,sha256,width:q.width,height:q.height,bytes:q.bytes});
   qualities.push(quality||null);
  }
  // Legacy direct test callers may render a preview, but production always
  // supplies a separate reviewer. No accepted review means no output to upload.
  let localScreen=null;
  if(screenSample){
   try{
    const source=await screenSample(inputPath);
    const samples=[];
    for(const file of files)samples.push(await screenSample(file));
    localScreen=require('./thumbnail-local-screen').screenCandidates(source,samples);
   }catch{
    localScreen={reviewEligible:false,ratings:[],method:'decoded_rgb64x36_screen_v2',state:'sample_unavailable',publicationAuthorized:false};
   }
  }
  const result=localScreen&&!localScreen.reviewEligible?{state:'local_screen_held',review:null}:
   reviewCandidates?await reviewCandidates(receipts,files):null;
  const selectedIndex=reviewCandidates?result?.review?.selectedIndex:null;
  const candidate=selectedIndex==null?null:receipts[selectedIndex];
  const approval=result?.state==='lumen_advice_ready'&&candidate&&(!localScreen||localScreen.ratings.some(r=>r.index===selectedIndex&&r.comparisonEligible))&&
   result.review.ratings?.some(r=>r.index===selectedIndex&&r.passed===true&&r.sha256===candidate.sha256);
  const winner=reviewCandidates||screenSample?(approval?selectedIndex:null):0;
  if(winner!==null)await fs.copyFile(files[winner],outputPath);
  return {selectedQuality:winner===null?null:qualities[winner],approved:Boolean(approval),
   receipt:{version:3,candidates:receipts,selectedIndex:winner,reviewState:result?.state||'not_reviewed',
    localScreen,review:result?.review||null,modelReviewPassed:Boolean(approval),alternateImagesRetained:false,
    visualQualityVerified:false,originalConceptArt:false,abExperimentStarted:false,marketPerformanceVerified:false}};
 }finally{for(const file of files)await fs.rm(file,{force:true}).catch(()=>{});}
}
module.exports={renderCreativeCandidates};
