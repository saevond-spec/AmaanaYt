'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {frameMotion,motionWindows,sampleMotion}=require('../src/native-motion');
const {selectHighlights,createNativeClips}=require('../src/native-clips-shadow');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {promisify}=require('node:util'),exec=promisify(require('node:child_process').execFile);
const binary=require('ffmpeg-static');
test('native motion measures normalized pixel differences and rejects partial or oversized frames',()=>{
 const n=64*36;const s=frameMotion(Buffer.concat([Buffer.alloc(n),Buffer.alloc(n,255),Buffer.alloc(n,255)]));
 assert.deepEqual(s,[{time:.5,change:1},{time:1,change:0}]);assert.throws(()=>frameMotion(Buffer.alloc(n+1)));assert.throws(()=>frameMotion(Buffer.alloc(n*123)));
});
test('static and short sources retain the full eligible window',()=>{
 assert.deepEqual(motionWindows([{time:1,change:.001}],30),[{start:0,end:30,score:.5,signal:'full_window'}]);
 assert.equal(motionWindows([{time:1,change:.9}],12)[0].end,12);
});
test('late action outranks a static opening without overlapping or exceeding source duration',()=>{
 const samples=Array.from({length:119},(_,i)=>({time:(i+1)/2,change:i>80&&i<100?.55:.002}));
 const candidates=motionWindows(samples,60),[best]=selectHighlights(candidates,60,1);
 assert.ok(best.start>=24&&best.start<=42);assert.equal(best.end-best.start,20);
 assert.ok(candidates.every(c=>c.start>=0&&c.end<=60&&c.score>=0&&c.score<=1));
 assert.throws(()=>motionWindows([],61));
});
test('real FFmpeg scans a synthetic scene transition and integrated shadow renders the selected window',async(t)=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-motion-test-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const id='22222222-2222-2222-2222-222222222222',input=path.join(root,id+'-source.mp4');
 await exec(binary,['-nostdin','-v','error','-f','lavfi','-i','color=c=black:s=320x180:r=12:d=22','-f','lavfi','-i','testsrc2=size=320x180:rate=12:duration=8','-f','lavfi','-i','sine=frequency=440:duration=30','-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0[v]','-map','[v]','-map','2:a:0','-c:v','libx264','-threads','1','-c:a','aac',input],{timeout:60000});
 const samples=await sampleMotion(binary,input,30);
 assert.ok(samples.length>=55&&samples.length<=60);assert.ok(samples.some(s=>s.time>=21&&s.change>.05));
 const [best]=selectHighlights(motionWindows(samples,30),30,1);assert.ok(best.start>0);assert.equal(best.end-best.start,20);
 const env={AMAANA_NATIVE_CLIPS_MODE:'shadow',AMAANA_NATIVE_CLIPS_DATABASE_HOST:'ep-test.neon.tech',AMAANA_NATIVE_CLIPS_DATABASE_URL:'postgresql://amaana_clips_runtime:fake@ep-test.neon.tech/amaana_native_clips?sslmode=require'};
 class Pool{on(){}async query(sql){return {rows:sql.includes('current_database')?[{db:'amaana_native_clips',role:'amaana_clips_runtime',reserve_allowed:true,direct_update:false}]:[]};}async end(){}}
 const draft={id,sourceType:'twitch_vod',discoverySource:'twitch_community_clip',twitchBroadcasterId:'123',twitchEditorId:'123',duration:30,visualGameplayVerification:{confidence:.9}};
 const runtime=createNativeClips({env,root,video:require('../src/video'),Pool,binary,verifyExisting:()=>true,logger:{info(){},warn(){}}});
 assert.equal((await runtime.probe()).ready,true);
 const result=await runtime.shadow({draft,input});assert.equal(result.state,'render_verified');assert.equal(result.published,false);assert.equal(result.signal,'pixel_motion');assert.ok(result.windowStart>0);assert.equal(result.windowEnd-result.windowStart,20);assert.ok(result.bytes>0);assert.equal(runtime.status().additionalVisionCalls,0);
 assert.deepEqual(await fs.readdir(root),[path.basename(input)]);
});
