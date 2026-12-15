'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {execFile}=require('node:child_process'),{promisify}=require('node:util');
const ffmpeg=require('ffmpeg-static'),exec=promisify(execFile);
const video=require('../src/video');
const {prepare,parseShort}=require('../src/quick-remix');
const {createContentHasher}=require('../src/cloud-original-integrity');
const {buildPackage,resultPage}=require('../src/quick-remix-seo');
test('Quick Remix: real FFmpeg fixture, streamed hash, audio, SEO, cleanup; provider responses simulated', {timeout:180000},async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-remix-test-'));
 try{
  const input=path.join(root,'fixture.mp4');
  await exec(ffmpeg,['-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=1080x1920:rate=12','-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','11','-c:v','libx264','-threads','1','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac',input],{timeout:60000});
  const bytes=await fs.readFile(input),h=createContentHasher();h.update(bytes);const digest=h.finish();
  const id=parseShort('https://youtube.com/shorts/AbCdEf123_-');
  const meta={'.tag':'file',name:id+'.mp4',path_lower:'/originals/'+id.toLowerCase()+'.mp4',id:'id:fixture',rev:'fixture-rev',size:bytes.length,content_hash:digest.contentHash};
  let ownerChecks=0,providerCalls=0;
  const fetcher=async(url,options)=>{
   providerCalls++;
   if(url==='https://api.dropboxapi.com/oauth2/token')return new Response(JSON.stringify({access_token:'fixture-token'}));
   if(url==='https://api.dropboxapi.com/2/files/get_metadata'){
    assert.equal(JSON.parse(options.body).path,'/Originals/'+id+'.mp4');return new Response(JSON.stringify(meta));
   }
   if(url==='https://content.dropboxapi.com/2/files/download'){
    assert.equal(JSON.parse(options.headers['Dropbox-API-Arg']).path,'/Originals/'+id+'.mp4');
    return new Response(bytes,{headers:{'Dropbox-API-Result':JSON.stringify(meta)}});
   }
   assert.fail('Unexpected network target');
  };
  const args={id,mode:'full',store:{getCloudOwnerGrant:async()=>({appFolderConfirmed:true,key:'fixture_key',refresh:'fixture-refresh'})},env:{},video,root,fetcher,canRender:()=>true,checkOwner:async value=>{ownerChecks++;return value===id;}};
  const prepared=await prepare(args);
  try{
   assert.equal(ownerChecks,1);assert.equal(providerCalls,3);
   assert.equal(prepared.receipt.decoded,true);assert.equal(prepared.receipt.width,1080);assert.equal(prepared.receipt.height,1920);
   assert.ok(Math.abs(prepared.receipt.durationSeconds-11)<=.3);
   // Decode audio explicitly, rather than assuming optional mapping worked.
   await exec(ffmpeg,['-nostdin','-v','error','-i',prepared.output,'-map','0:a:0','-f','null','-'],{timeout:30000});
   const live={id,snippet:{channelId:'UC8C-RJ78JgAYHcNzptz2r7w',liveBroadcastContent:'none',title:'Fixture only',description:'Synthetic technical test',tags:['fixture']},status:{privacyStatus:'public'},contentDetails:{duration:'PT11S'}};
   const pkg=buildPackage(live,null);assert.ok(pkg.tags.includes('@saevond'));assert.equal(pkg.automaticPublication,false);
   assert.ok(resultPage(pkg,{token:'a'.repeat(48)}).includes('Save prepared MP4'));
   console.log(JSON.stringify({event:'quick_remix_fixture_receipt',duration:prepared.receipt.durationSeconds,width:1080,height:1920,bytes:(await fs.stat(prepared.output)).size,audioDecoded:true,providerSimulated:true,genuineGameplay:false,publication:false}));
  }finally{await prepared.cleanup();}
  await assert.rejects(fs.stat(prepared.output),{code:'ENOENT'});
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
