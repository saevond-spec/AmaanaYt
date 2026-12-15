'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const {verifyThumbnailOutput}=require('./thumbnail-output-verification');
const {styleRecipe}=require('./thumbnail-creative-styles');
// Render a bounded set of alternatives. Retain only the selected upload and
// metadata receipts; these are not live A/B experiments or audience results.
async function renderCreativeCandidates({plan,headline,language,sourceQuality,inputPath,outputPath,renderThumbnail,renderJapanese}){
 const options=plan?.options;
 if(!Array.isArray(options)||options.length!==3||new Set(options).size!==3||
  !options.every(id=>styleRecipe(id))||!options.includes(plan.selected)||!sourceQuality?.hdSourceGeometryVerified)throw Error('Invalid creative candidate plan');
 const local=sourceQuality.composition?.placement==='top_left'?'top_left':'bottom_left';
 // Never override a strong local signal with unverified model advice.
 const composition=sourceQuality.composition;
 const decisive=composition&&Math.abs(composition.upper?.clutter-composition.lower?.clutter)>=.10;
 const suggested=plan.gemmaAdvice?.placement;
 const primary=!decisive&&['top_left','bottom_left'].includes(suggested)?suggested:local;
 const variants=[plan.selected,...options.filter(id=>id!==plan.selected)];
 const receipts=[];
 let selectedQuality=null;
 for(let i=0;i<variants.length;i++){
  const styleId=variants[i],placement=i===1?(primary==='top_left'?'bottom_left':'top_left'):primary;
  const file=i===0?outputPath:path.join(path.dirname(outputPath),'candidate-'+i+'.jpg');
  try{
   const quality=language==='ja'?await renderJapanese(inputPath,file,{headline,styleId,placement}):
    await renderThumbnail(inputPath,file,{headline,styleId,placement,maxWidth:1280});
   const bytes=await fs.readFile(file),q=verifyThumbnailOutput(bytes);
   if(q.width!==1280||q.height!==720)throw Error('Creative candidate must preserve HD geometry');
   if(language==='ja'&&(!quality?.decoded||!Number.isSafeInteger(quality.lightPixels)||quality.lightPixels<100))throw Error('Invalid Japanese candidate');
   const sha256=crypto.createHash('sha256').update(bytes).digest('hex');
   if(receipts.some(r=>r.sha256===sha256))throw Error('Duplicate creative candidate');
   receipts.push({styleId,placement,sha256,width:q.width,height:q.height,bytes:q.bytes});
   if(i===0)selectedQuality=quality||null;
  }finally{if(i!==0)await fs.rm(file,{force:true}).catch(()=>{});}
 }
 return {selectedQuality,receipt:{version:1,candidates:receipts,selectedIndex:0,
  alternateImagesRetained:false,visualQualityVerified:false,originalConceptArt:false,
  abExperimentStarted:false,marketPerformanceVerified:false}};
}
module.exports={renderCreativeCandidates};
