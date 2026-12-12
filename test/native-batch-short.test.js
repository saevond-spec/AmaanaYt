'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {promisify}=require('node:util'),exec=promisify(require('node:child_process').execFile);
const binary=require('ffmpeg-static'),video=require('../src/video');
const {verifiedSegment,createNativeBatchShort,extractCaptions}=require('../src/native-batch-short');
const clip={timestampVerification:{verified:true},visualGameplayVerification:{verified:true,totalFrames:5,activeGameplayFrames:4,confidence:.9}};
const env={AMAANA_NATIVE_CLIPS_BATCH_MODE:'native'};
test('native batch requires timestamp and strong visual evidence',()=>{
 assert.ok(verifiedSegment(clip));assert.equal(verifiedSegment({...clip,timestampVerification:{verified:false}}),false);assert.equal(verifiedSegment({...clip,visualGameplayVerification:{...clip.visualGameplayVerification,activeGameplayFrames:3}}),false);
});
test('disabled and unready batch modes never render or call external services',async()=>{
 const render=()=>{throw Error('must not render');};
 for(const options of [{env:{},ready:()=>true},{env,ready:()=>false}]){
 const f=createNativeBatchShort({...options,render,binary});assert.equal(await f({clip,length:12}),false);
 }
});
test('real FFmpeg native batch renders embedded captions and handles captionless media without fabricated speech',async(t)=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-batch-test-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const src=path.join(directory,'source-0.mp4'),plain=path.join(directory,'source-1.mp4'),srt=path.join(directory,'fixture.srt');
 await fs.writeFile(srt,'1\n00:00:01,000 --> 00:00:09,000\nVerified synthetic caption\n\n');
 await exec(binary,['-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=12:duration=12','-f','lavfi','-i','sine=frequency=440:duration=12','-c:v','libx264','-threads','1','-c:a','aac',plain],{timeout:60000});
 await exec(binary,['-nostdin','-v','error','-i',plain,'-i',srt,'-map','0:v','-map','0:a','-map','1:0','-c:v','copy','-c:a','copy','-c:s','mov_text',src],{timeout:30000});
 const extracted=path.join(directory,'extracted.srt');assert.equal(await extractCaptions(binary,src,extracted,12),true);
 assert.match(await fs.readFile(extracted,'utf8'),/Verified synthetic caption/);
 const events=[];const f=createNativeBatchShort({env,ready:()=>true,binary,video,logger:{info:s=>events.push(JSON.parse(s)),warn:s=>events.push(JSON.parse(s))}});
 const output=path.join(directory,'short-0.mp4'),noCaption=path.join(directory,'short-1.mp4');
 assert.equal(await f({source:src,shortPath:output,length:12,clip,directory}),true);
 assert.equal(await f({source:plain,shortPath:noCaption,length:12,clip,directory}),true);
 assert.equal(events[0].captioned,true);assert.equal(events[1].captioned,false);assert.equal(events[0].additionalUploads,0);
 assert.equal((await video.validateShort(output,12)).width,720);
 assert.notDeepEqual(await fs.readFile(output),await fs.readFile(noCaption));
 assert.equal(await f({source:src,shortPath:output,length:12,clip,directory}),false);
 assert.equal(await f({source:src,shortPath:path.join(directory,'short-2.mp4'),length:11,clip,directory}),false);
 assert.equal((await fs.readdir(directory)).filter(n=>n.startsWith('.native-batch-')).length,0);
});
test('render error leaves no partial output and returns legacy fallback',async(t)=>{
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-batch-fallback-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const source=path.join(directory,'source-0.mp4'),shortPath=path.join(directory,'short-0.mp4');await fs.writeFile(source,'fixture');
 const f=createNativeBatchShort({env,ready:()=>true,binary,video:{inspectMedia:async()=>({width:1280,height:720,durationSeconds:12})},render:async({output})=>{await fs.writeFile(output,'partial');throw Error('render error');},logger:{info(){},warn(){}}});
 assert.equal(await f({source,shortPath,length:12,clip,directory}),false);assert.deepEqual(await fs.readdir(directory),['source-0.mp4']);
});
