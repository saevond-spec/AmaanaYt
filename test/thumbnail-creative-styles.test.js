'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {creativePlan,styleRecipe}=require('../src/thumbnail-creative-styles');
const {createThumbnailFromImage}=require('../src/video');
const {verifyThumbnailOutput}=require('../src/thumbnail-output-verification');
test('creative plans are game-specific, deterministic, diverse, and never claim original art',()=>{
 const expected={'GTA 6':'neon','GTA 5':'thriller','GTA Online':'neon','ARC Raiders':'scifi','Apex Legends':'esports','NARAKA: BLADEPOINT':'anime','Days Gone':'atmospheric'};
 for(const [game,first] of Object.entries(expected)){
  const source={title:game+' gameplay',privacyStatus:'public'};
  const p=creativePlan(source,'abcdefghijk');
  assert.equal(p.game,game);assert.equal(p.options[0],first);assert.equal(p.options.length,3);
  assert.ok(p.options.includes(p.selected));assert.deepEqual(p,creativePlan(source,'abcdefghijk'));
  assert.equal(p.originalConceptArt,false);assert.equal(p.publicationVerified,false);
 }
 const seen=new Set(Array.from({length:40},(_,i)=>creativePlan({title:'ARC Raiders extraction',privacyStatus:'public'},'video'+String(i).padStart(6,'0')).selected));
 assert.equal(seen.size,3);
 assert.equal(creativePlan({title:'GTA 6 vs GTA 5',privacyStatus:'public'},'abcdefghijk'),null);
 assert.equal(styleRecipe('constructor'),null);
 assert.equal(styleRecipe('unknown'),null);
 assert.equal(creativePlan({title:'Apex Legends',privacyStatus:'unlisted'},'abcdefghijk'),null);
});
test('all ten creative styles render distinct valid JPEGs from one decoded source',async()=>{
 const {execFileSync}=require('node:child_process'),ffmpeg=require('ffmpeg-static'),crypto=require('node:crypto');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-creative-styles-'));
 try{
  const input=path.join(dir,'source.png');
  execFileSync(ffmpeg,['-nostdin','-v','error','-y','-f','lavfi','-i','testsrc2=size=1280x720','-frames:v','1','-threads','1',input],{timeout:20000});
  const hashes=new Set();
  for(const styleId of ['cinematic','neon','thriller','scifi','atmospheric','anime','esports','minimal','cyberpunk','painterly']){
   const output=path.join(dir,styleId+'.jpg');
   await createThumbnailFromImage(input,output,{headline:'FINAL EXTRACTION',styleId});
   const bytes=await fs.readFile(output),q=verifyThumbnailOutput(bytes);
   assert.equal(q.width,1280);assert.equal(q.height,720);assert.equal(q.publicationVerified,false);
   hashes.add(crypto.createHash('sha256').update(bytes).digest('hex'));
  }
  assert.equal(hashes.size,10);
  await assert.rejects(createThumbnailFromImage(input,path.join(dir,'invalid.jpg'),{headline:'FINAL EXTRACTION',styleId:'unknown'}),/Unsupported thumbnail art direction/);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});
