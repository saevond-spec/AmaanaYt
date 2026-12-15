'use strict';
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {verifyCloudOriginal}=require('./cloud-original-integrity');
async function probeCloudRender({candidate,bearer,fetcher=fetch,video,canRender,root=os.tmpdir(),onRendered}){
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
  const plan=await video.planOwnedHdShort(input);
  if(!Number.isFinite(plan?.start)||plan.start<0||!Number.isFinite(plan.length)||plan.length<10)throw Error('Invalid clip plan');
  if(!await canRender())throw Error('Render resource gate closed');
  const length=Math.min(15,plan.length);
  const result=await video.renderOwnedHdShort(input,output,{start:plan.start,length});
  if(result?.decoded!==true||result.width!==1080||result.height!==1920||!Number.isFinite(result.durationSeconds)||Math.abs(result.durationSeconds-length)>.3)throw Error('Invalid render receipt');
  const stat=await fs.stat(output);
  if(!stat.isFile()||stat.size<=0||stat.size>128*1024*1024)throw Error('Invalid preview size');
  const upload=onRendered?await onRendered({candidate,integrity,render:result,output}):null;
  return {...integrity,uploadStage:upload?.state||'not_requested',renderProbe:'decoded_hd_preview',width:result.width,height:result.height,durationSeconds:result.durationSeconds,layout:result.layout,visualReviewVerified:false,previewRetained:false,publication:false};
 }finally{await fs.rm(dir,{recursive:true,force:true});}
}
module.exports={probeCloudRender};
