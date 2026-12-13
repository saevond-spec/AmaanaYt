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
