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
