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
   assert.ok(r.x+Math.max(...r.lineWidths)<=r.panelWidth);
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

test('Lumen chooses the less cluttered region without claiming subject recognition',()=>{
 const {thumbnailCompositionSignal}=require('../src/thumbnail-output-verification');
 const sample=(detail)=>Buffer.from(Array.from({length:64*36},(_,i)=>{
  const x=i%64,y=Math.floor(i/64),busy=detail==='both'||(detail==='upper'?y<18:y>=18);
  return busy?((x+y)%2)*180+30:100;
 }));
 const upper=thumbnailCompositionSignal(sample('upper'));
 const lower=thumbnailCompositionSignal(sample('lower'));
 assert.equal(upper.placement,'bottom_left');
 assert.equal(lower.placement,'top_left');
 assert.equal(thumbnailCompositionSignal(sample('both')).placement,'bottom_left');
 assert.equal(lower.subjectRecognitionVerified,false);
 assert.ok(lower.upper.clutter+.10<lower.lower.clutter);
 assert.throws(()=>thumbnailCompositionSignal(Buffer.alloc(20)),/Invalid thumbnail composition/);
});
test('Lumen adaptive panels fit the upper and lower safe areas at five resolutions',()=>{
 const {thumbnailTextLayout}=require('../src/video');
 for(const [w,h] of [[640,360],[1280,720],[1920,1080],[2560,1440],[3840,2160]]){
  for(const title of ['GTA 6','FINAL EXTRACTION FIGHT','NARAKA BLADEPOINT','APEX LEGENDS']){
   const top=thumbnailTextLayout(title,w,h,'top_left'),bottom=thumbnailTextLayout(title,w,h,'bottom_left');
   assert.equal(top.placement,'top_left');assert.equal(bottom.placement,'bottom_left');
   assert.ok(top.panelY+top.panelHeight<=Math.ceil(h*.345));
   assert.ok(bottom.panelY>=h*.65);assert.ok(bottom.panelY+bottom.panelHeight<=h*.96);
   assert.ok(top.panelWidth<=w*.78);
   assert.deepEqual(top.lineWidths,bottom.lineWidths);assert.equal(top.glyphHeight,bottom.glyphHeight);
   assert.ok(top.mobileGlyphHeightAt320>=10);
  }
 }
 assert.throws(()=>thumbnailTextLayout('GTA 6',1280,720,'center'),/Unsupported thumbnail placement/);
});
test('Lumen renders actual distinct top and bottom placement JPEGs',async()=>{
 const {execFileSync}=require('node:child_process'),ffmpeg=require('ffmpeg-static');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-placement-'));
 try{
  const input=path.join(dir,'source.png'),top=path.join(dir,'top.jpg'),bottom=path.join(dir,'bottom.jpg');
  execFileSync(ffmpeg,['-nostdin','-v','error','-y','-f','lavfi','-i','testsrc2=size=1280x720','-frames:v','1','-threads','1',input],{timeout:20000});
  const source=await require('../src/video').inspectThumbnailSource(input);
  assert.ok(['top_left','bottom_left'].includes(source.composition.placement));
  for(const [placement,output] of [['top_left',top],['bottom_left',bottom]]){
   await createThumbnailFromImage(input,output,{headline:'FINAL EXTRACTION',styleId:'scifi',placement});
   const q=verifyThumbnailOutput(await fs.readFile(output));
   assert.equal(q.width,1280);assert.equal(q.height,720);
  }
  assert.notDeepEqual(await fs.readFile(top),await fs.readFile(bottom));
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('public thumbnail readback distinguishes approved render, unchanged source and unrelated image',()=>{
 const {compareThumbnailReadback}=require('../src/thumbnail-output-verification');
 const source=Buffer.alloc(64*36*3,70),candidate=Buffer.alloc(source.length,100);
 assert.equal(compareThumbnailReadback(source,candidate,Buffer.alloc(source.length,101)).publicationVerified,true);
 assert.equal(compareThumbnailReadback(source,candidate,source).publicationVerified,false);
 assert.equal(compareThumbnailReadback(source,candidate,Buffer.alloc(source.length,160)).publicationVerified,false);
 assert.equal(compareThumbnailReadback(source,source,source).state,'indistinguishable_edit');
 assert.throws(()=>compareThumbnailReadback(source,candidate,Buffer.alloc(1)),/Invalid RGB sample/);
});
test('actual render is distinguishable from source using bounded RGB samples',async()=>{
 const {thumbnailReadbackSample}=require('../src/video');
 const {compareThumbnailReadback,fetchPublicThumbnailReadback}=require('../src/thumbnail-output-verification');
 const {execFileSync}=require('node:child_process'),ffmpeg=require('ffmpeg-static');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-public-thumb-'));
 try{
  const input=path.join(dir,'source.png'),output=path.join(dir,'candidate.jpg');
  execFileSync(ffmpeg,['-nostdin','-v','error','-y','-f','lavfi','-i','testsrc2=size=1280x720','-frames:v','1','-threads','1',input],{timeout:20000});
  await createThumbnailFromImage(input,output,{headline:'FINAL EXTRACTION',styleId:'scifi'});
  const original=await thumbnailReadbackSample(input),candidate=await thumbnailReadbackSample(output);
  assert.equal(compareThumbnailReadback(original,candidate,original).publicationVerified,false);
  assert.equal(compareThumbnailReadback(original,candidate,candidate).publicationVerified,true);
  const bytes=await fs.readFile(output);
  const got=await fetchPublicThumbnailReadback('abcdefghijk',{fetchImpl:async(url,options)=>{
   assert.equal(url,'https://i.ytimg.com/vi/abcdefghijk/maxresdefault.jpg');assert.equal(options.redirect,'error');
   return new Response(bytes,{headers:{'content-type':'image/jpeg'}});
  }});
  assert.deepEqual(got,bytes);
  await assert.rejects(fetchPublicThumbnailReadback('../invalid',{fetchImpl:async()=>{throw Error('should not fetch');}}),/Invalid video ID/);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
