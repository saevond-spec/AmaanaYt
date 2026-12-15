'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {verifyThumbnailOutput}=require('../src/thumbnail-output-verification');
const {createThumbnailFromImage,thumbnailOverlay}=require('../src/video');
test('Lumen verifies actual source dimensions and renders a bounded landscape JPEG',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-lumen-test-'));
 try{
  const input=path.join(dir,'fixture.png'),output=path.join(dir,'edited.jpg');
  await fs.writeFile(input,thumbnailOverlay('GAMEPLAY',1280,720));
  await createThumbnailFromImage(input,output,{headline:'GTA 6',sourceWidth:3840,sourceHeight:2160});
  const quality=verifyThumbnailOutput(await fs.readFile(output));
  assert.equal(quality.width,1280);assert.equal(quality.height,720);
  assert.equal(quality.geometryVerified,true);assert.equal(quality.publicationVerified,false);
  assert.equal(quality.visualQuality,'unverified');
  await fs.writeFile(input,thumbnailOverlay('GAMEPLAY',120,90));
  await assert.rejects(()=>createThumbnailFromImage(input,output,{headline:'GTA 6',sourceWidth:1280,sourceHeight:720}),/source geometry/);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
test('Lumen rejects malformed and oversized JPEG data',()=>{
 for(const data of [Buffer.alloc(0),Buffer.from([255,216,255,217]),Buffer.alloc(2*1024*1024+1)])assert.throws(()=>verifyThumbnailOutput(data));
});

test('Lumen image signal distinguishes flat and detailed samples without claiming gameplay verification',()=>{
 const {thumbnailSourceSignal}=require('../src/thumbnail-output-verification');
 assert.equal(thumbnailSourceSignal(Buffer.alloc(64*36,120)).nonBlankSignal,false);
 const pattern=Buffer.from(Array.from({length:64*36},(_,i)=>((i%64+Math.floor(i/64))%2)*180+30));
 const r=thumbnailSourceSignal(pattern);
 assert.equal(r.nonBlankSignal,true);assert.equal(r.semanticGameplayVerified,false);assert.equal(r.visualQualityVerified,false);
 assert.throws(()=>thumbnailSourceSignal(Buffer.alloc(7)),/Invalid thumbnail signal/);
});
test('Lumen rejects decoded SD images despite advertised high resolution and accepts a detailed HD fixture',async()=>{
 const {inspectThumbnailSource}=require('../src/video');
 const {execFileSync}=require('node:child_process');
 const ffmpeg=require('ffmpeg-static');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-lumen-source-'));
 try{
  const low=path.join(dir,'low.png'),hd=path.join(dir,'hd.png'),flat=path.join(dir,'flat.png');
  const render=(source,dest)=>execFileSync(ffmpeg,['-nostdin','-v','error','-y','-f','lavfi','-i',source,'-frames:v','1','-threads','1',dest],{timeout:20000});
  render('testsrc2=size=640x360',low);
  render('testsrc2=size=1280x720',hd);
  render('color=c=gray:size=1280x720',flat);
  await assert.rejects(inspectThumbnailSource(low),/Decoded HD landscape/);
  await assert.rejects(inspectThumbnailSource(flat),/flat or lacks sufficient/);
  const checked=await inspectThumbnailSource(hd);
  assert.equal(checked.width,1280);assert.equal(checked.height,720);assert.equal(checked.nonBlankSignal,true);
  assert.equal(checked.semanticGameplayVerified,false);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
