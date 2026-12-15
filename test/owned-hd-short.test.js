'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {ownedHdShortLayout,renderOwnedHdShort,planOwnedHdShort}=require('../src/video');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const exec=require('node:util').promisify(require('node:child_process').execFile);
const binary=require('ffmpeg-static');
test('HD source gate distinguishes portrait and landscape and rejects low resolution',()=>{
 assert.equal(ownedHdShortLayout({width:1920,height:1080}),'landscape_fit');
 assert.equal(ownedHdShortLayout({width:1080,height:1920}),'portrait_native');
 for(const media of [{width:1280,height:720},{width:720,height:1280},{width:1920,height:800},{width:NaN,height:1920},{width:1920,height:5000}])assert.equal(ownedHdShortLayout(media),null);
});
test('actual synthetic HD source decodes to a 1080x1920 private preview',{timeout:120000},async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-hd-test-'));
 try{
  const input=path.join(dir,'source.mp4'),output=path.join(dir,'preview.mp4');
  await exec(binary,['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:s=1920x1080:r=15:d=10','-c:v','libx264','-threads','1','-preset','ultrafast','-pix_fmt','yuv420p',input],{timeout:40000});
  const result=await renderOwnedHdShort(input,output,{start:0,length:10});
  assert.equal(result.width,1080);assert.equal(result.height,1920);
  assert.equal(result.sourceHeight,1080);assert.equal(result.layout,'landscape_fit');
  assert.equal(result.nativeVerticalSource,false);assert.equal(result.decoded,true);
  assert.equal(result.visualReviewVerified,false);assert.equal(result.publication,false);
  assert.ok((await fs.stat(output)).size>0);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('automatic HD preview selects and decodes a real FFmpeg fixture without claiming gameplay or publication',{timeout:120000},async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-hd-auto-'));
 try{
  const input=path.join(dir,'source.mp4'),output=path.join(dir,'preview.mp4');
  await exec(binary,['-nostdin','-v','error','-f','lavfi','-i','testsrc2=s=1920x1080:r=15:d=24','-c:v','libx264','-threads','1','-preset','ultrafast','-pix_fmt','yuv420p',input],{timeout:45000});
  const plan=await planOwnedHdShort(input);
  assert.ok(plan.start>=0&&plan.start+plan.length<=24.05);
  assert.ok(plan.length>=10&&plan.length<=60);assert.ok(plan.candidateCount>0);
  assert.equal(plan.semanticGameplayVerified,false);assert.equal(plan.publication,false);
  const result=await renderOwnedHdShort(input,output,plan);
  assert.equal(result.width,1080);assert.equal(result.height,1920);assert.equal(result.decoded,true);
  assert.equal(result.visualReviewVerified,false);assert.equal(result.publication,false);
  assert.ok((await fs.stat(output)).size>0);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
