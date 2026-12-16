'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path'),{createHash}=require('node:crypto');
const {probeCloudRender}=require('../src/cloud-verified-render-probe');
const bytes=Buffer.from('synthetic media fixture'),sha=b=>createHash('sha256').update(b).digest();
const candidate={videoId:'Abcdef12345',fileId:'id:test',revision:'r1',bytes:bytes.length,contentHash:sha(sha(bytes)).toString('hex')};
const meta={id:candidate.fileId,rev:candidate.revision,size:candidate.bytes,content_hash:candidate.contentHash,name:candidate.videoId+'.mp4',path_lower:'/originals/'+candidate.videoId.toLowerCase()+'.mp4'};
async function fixture(fn){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-test-'));
 let plans=0,renders=0;
 const video={planOwnedHdShort:async input=>{plans++;assert.deepEqual(await fs.readFile(input),bytes);return {start:2,length:25};},renderOwnedHdShort:async(input,output,opts)=>{renders++;assert.deepEqual(opts,{start:2,length:15});await fs.writeFile(output,'synthetic preview');return {decoded:true,width:1080,height:1920,durationSeconds:15,layout:'landscape_fit'};}};
 const opts={root,candidate,bearer:'test',video,canRender:()=>true,fetcher:async()=>new Response(bytes,{headers:{'Dropbox-API-Result':JSON.stringify(meta)}})};
 try{await fn(opts,()=>({plans,renders}));assert.deepEqual(await fs.readdir(root),[]);}finally{await fs.rm(root,{recursive:true,force:true});}
}
test('verified media reaches private render probe and all temporary files are removed',async()=>fixture(async(opts,counts)=>{
 const r=await probeCloudRender(opts);assert.equal(r.storageBytesVerified,true);assert.equal(r.renderProbe,'decoded_hd_preview');assert.equal(r.youtubeSourceIdentityVerified,false);assert.equal(r.visualReviewVerified,false);assert.equal(r.publication,false);assert.equal(r.previewRetained,false);assert.deepEqual(counts(),{plans:1,renders:1});
}));
test('corrupted media never reaches renderer and temporary files are removed',async()=>fixture(async(opts,counts)=>{
 const bad=Buffer.from(bytes);bad[0]^=1;opts.fetcher=async()=>new Response(bad,{headers:{'Dropbox-API-Result':JSON.stringify(meta)}});
 await assert.rejects(probeCloudRender(opts));assert.deepEqual(counts(),{plans:0,renders:0});
}));
test('closed resource gate blocks network and rendering',async()=>fixture(async(opts,counts)=>{
 opts.canRender=()=>false;opts.fetcher=()=>{throw Error('Unexpected network');};await assert.rejects(probeCloudRender(opts),/resource gate/);assert.deepEqual(counts(),{plans:0,renders:0});
}));
test('render failure cleans temporary files',async()=>fixture(async(opts)=>{
 opts.video.renderOwnedHdShort=async()=>{throw Error('render failed');};await assert.rejects(probeCloudRender(opts),/render failed/);
}));

test('verified landscape source supplies three frame candidates and selected provenance receipt without retaining files',async()=>fixture(async(opts,counts)=>{
 const times=[];
 opts.video.extractOwnedThumbnailFrame=async(input,output,timestamp)=>{
  assert.deepEqual(await fs.readFile(input),bytes);times.push(timestamp);
  await fs.writeFile(output,'synthetic frame');
  return {decoded:true,hdSourceGeometryVerified:true,width:1280,height:720,sourceWidth:1920,sourceHeight:1080,
   timestampSeconds:timestamp,sha256:'a'.repeat(64),nonBlankSignal:true,luminanceSpread:timestamp===9.5?170:100,edgeFraction:.2};
 };
 const r=await probeCloudRender(opts);
 assert.deepEqual(times,[5,9.5,14]);
 assert.equal(r.thumbnailFrame.state,'decoded_original_frame');
 assert.equal(r.thumbnailFrame.timestampSeconds,9.5);
 assert.equal(r.thumbnailFrame.contentHash,candidate.contentHash);
 assert.equal(r.thumbnailFrame.candidatesValidated,3);
 assert.equal(r.thumbnailFrame.youtubeSourceIdentityVerified,false);
 assert.equal(r.thumbnailFrame.retained,false);
 assert.equal(r.thumbnailFrame.publication,false);
 assert.deepEqual(counts(),{plans:1,renders:1});
}));
test('original frame extraction decodes real FFmpeg HD landscape media and rejects out-of-range timestamps',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-frame-test-'));
 try{
  const input=path.join(root,'source.mp4'),output=path.join(root,'frame.jpg');
  require('node:child_process').execFileSync(require('ffmpeg-static'),['-nostdin','-v','error','-y','-f','lavfi','-i','testsrc2=size=1280x720:rate=10','-t','2','-c:v','libx264','-preset','ultrafast','-threads','1',input],{timeout:30000});
  const {extractOwnedThumbnailFrame}=require('../src/video');
  const r=await extractOwnedThumbnailFrame(input,output,1);
  assert.equal(r.width,1280);assert.equal(r.height,720);assert.equal(r.decoded,true);
  assert.equal(r.sha256,createHash('sha256').update(await fs.readFile(output)).digest('hex'));
  assert.equal(r.semanticGameplayVerified,false);
  await assert.rejects(extractOwnedThumbnailFrame(input,path.join(root,'bad.jpg'),3),/Original landscape HD frame required/);
 }finally{await fs.rm(root,{recursive:true,force:true});}
});


test('source-bound prospect receipt distinguishes rendered motion candidates from semantic approval',async()=>fixture(async(opts)=>{
 opts.video.planOwnedHdShort=async()=>({start:2,length:15,scannedSeconds:60,coverageFraction:.1,windowsScanned:3,windowsAttempted:3,motionProspects:[{start:2,end:17,score:.8,motionProspect:true}]});
 const r=await probeCloudRender(opts);
 assert.equal(r.prospectScan.state,'motion_prospect_preview_rendered');
 assert.equal(r.prospectScan.contentHash,candidate.contentHash);
 assert.equal(r.prospectScan.coverageFraction,.1);
 assert.equal(r.prospectScan.semanticGameplayVerified,false);
 assert.equal(r.prospectScan.viralProbability,null);
 assert.equal(r.prospectScan.publication,false);
}));
test('missing or inconsistent scan evidence cannot be credited as a prospect',()=>{
 const {prospectReceipt}=require('../src/cloud-verified-render-probe');
 assert.equal(prospectReceipt({start:2},candidate,15).state,'scan_evidence_unavailable');
 const plan={start:2,scannedSeconds:0,coverageFraction:0,windowsScanned:0,windowsAttempted:3,motionProspects:[{start:2,end:17,score:.8,motionProspect:true}]};
 assert.equal(prospectReceipt(plan,candidate,15).state,'scan_evidence_unavailable');
});
