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

test('Lumen mobile composition chooses bounded one or two lines and preserves the duration badge area',()=>{
 const {thumbnailTextLayout,thumbnailHeadline}=require('../src/video');
 let checked=0;
 for(const [width,height] of [[640,360],[1280,720],[1920,1080],[2560,1440],[3840,2160]]){
  for(const title of ['GTA 6','ARC RAIDERS','APEX LEGENDS','NARAKA BLADEPOINT','FINAL EXTRACTION FIGHT','BATTLE ROYALE MATCH','ABCDEFGHIJKLMNOPQRSTUV','GTA ONLINE NIGHT RACE']){
   const r=thumbnailTextLayout(title,width,height);
   assert.equal(r.lines.join(' '),thumbnailHeadline(title));
   assert.ok(r.lines.length>=1&&r.lines.length<=2);
   assert.ok(r.panelWidth<=Math.floor(width*.78));
   assert.ok(r.panelY>=height*.65);
   assert.ok(r.panelY+r.panelHeight<=height*.96);
   assert.ok(r.x+Math.max(...r.lines.map(l=>l.length))*6*r.scale<=r.panelWidth);
   assert.ok(r.y+(r.lines.length*7+(r.lines.length-1)*2)*r.scale<=r.panelY+r.panelHeight);
   assert.ok(r.mobileGlyphHeightAt320>=10);
   checked++;
  }
 }
 assert.equal(checked,40);
 const r=thumbnailTextLayout('FINAL EXTRACTION FIGHT',1280,720);
 assert.equal(r.lines.length,2);
 assert.ok(r.mobileGlyphHeightAt320>=17);
});
