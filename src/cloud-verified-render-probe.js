'use strict';
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {verifyCloudOriginal}=require('./cloud-original-integrity');
async function probeCloudRender({candidate,bearer,fetcher=fetch,video,canRender,root=os.tmpdir(),onRendered,reviewRange,env=process.env}){
 if(!await canRender())throw Error('Render resource gate closed');
 const dir=await fs.mkdtemp(path.join(root,'amaana-cloud-probe-'));
 try{
  const input=path.join(dir,'source.mp4'),output=path.join(dir,'preview.mp4');
  const handle=await fs.open(input,'wx',0o600);
  let integrity;
  try{
   integrity=await verifyCloudOriginal({candidate,bearer,fetcher,onChunk:async chunk=>{
    if(!await canRender())throw Error('Render resource gate closed');
    await handle.writeFile(chunk);
   }});
  }finally{await handle.close();}
  if(!await canRender())throw Error('Render resource gate closed');
  // A cached Lens range is a review lead, not a verified event or source identity.
  const gameplayReview=reviewRange?await require('./lens-owned-temporal-review').reviewOwnedRange({candidate,integrity,range:reviewRange,video,input,directory:dir,canRender,env}):null;
  // Keep a targeted review separate from the existing explicit owner upload lane.
  // Do not turn an advisory range into an upload, even if it decodes.
  if(gameplayReview)return {...integrity,gameplayReview,uploadStage:'review_required',renderProbe:'targeted_frame_review',previewRetained:false,visualReviewVerified:false,publication:false};
  const plan=await video.planOwnedHdShort(input,{maxLength:15});
  if(!Number.isFinite(plan?.start)||plan.start<0||!Number.isFinite(plan.length)||plan.length<10)throw Error('Invalid clip plan');
  if(!await canRender())throw Error('Render resource gate closed');
  const length=Math.min(15,plan.length);
  const result=await video.renderOwnedHdShort(input,output,{start:plan.start,length});
  if(result?.decoded!==true||result.width!==1080||result.height!==1920||!Number.isFinite(result.durationSeconds)||Math.abs(result.durationSeconds-length)>.3)throw Error('Invalid render receipt');
  const stat=await fs.stat(output);
  if(!stat.isFile()||stat.size<=0||stat.size>128*1024*1024)throw Error('Invalid preview size');
  // Reuse verified source bytes while the private workspace exists. The
  // selected frame is a technical preview only, never a public thumbnail.
  let thumbnailFrame={state:'not_supported',publication:false};
  if(typeof video.extractOwnedThumbnailFrame==='function'&&result.layout==='landscape_fit'){
   const frames=[];
   for(const offset of [.2,.5,.8]){
    if(!await canRender())break;
    const timestamp=Number((plan.start+length*offset).toFixed(3));
    const file=path.join(dir,'frame-'+frames.length+'-'+offset+'.jpg');
    try{
     const frame=await video.extractOwnedThumbnailFrame(input,file,timestamp);
     if(frame.decoded===true&&frame.hdSourceGeometryVerified===true&&frame.width===1280&&frame.height===720&&
        frame.timestampSeconds===timestamp&&/^[a-f0-9]{64}$/.test(frame.sha256)&&frame.nonBlankSignal===true&&
        Number.isFinite(frame.luminanceSpread)&&Number.isFinite(frame.edgeFraction))frames.push(frame);
    }catch{/* Reject individual undecodable or low-detail frames. */}
   }
   // Prefer the strongest bounded detail/contrast signal; not a semantic
   // gameplay detector, aesthetic judgment or prediction of CTR.
   frames.sort((a,b)=>(b.luminanceSpread+100*b.edgeFraction)-(a.luminanceSpread+100*a.edgeFraction)||a.timestampSeconds-b.timestampSeconds);
   const chosen=frames[0];
   thumbnailFrame=chosen?{state:'decoded_original_frame',videoId:candidate.videoId,revision:candidate.revision,
    contentHash:candidate.contentHash,sha256:chosen.sha256,timestampSeconds:chosen.timestampSeconds,
    width:chosen.width,height:chosen.height,sourceWidth:chosen.sourceWidth,sourceHeight:chosen.sourceHeight,
    candidatesValidated:frames.length,storageBytesVerified:true,youtubeSourceIdentityVerified:false,
    semanticGameplayVerified:false,visualQualityVerified:false,retained:false,publication:false}:
    {state:'no_valid_frame',publication:false};
  }
  const upload=onRendered?await onRendered({candidate,integrity,render:result,output}):null;
  return {...integrity,thumbnailFrame,uploadStage:upload?.state||'not_requested',renderProbe:'decoded_hd_preview',width:result.width,height:result.height,durationSeconds:result.durationSeconds,layout:result.layout,visualReviewVerified:false,previewRetained:false,publication:false};
 }finally{await fs.rm(dir,{recursive:true,force:true});}
}
module.exports={probeCloudRender};
