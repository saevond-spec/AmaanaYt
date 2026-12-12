'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const exec=require('node:util').promisify(require('node:child_process').execFile);
const binary=require('ffmpeg-static'),video=require('../src/video');
const {benchmark}=require('../src/native-owned-benchmark');
const env={AMAANA_NATIVE_BENCHMARK_RUN:'owned-media-v1'};
test('benchmark is disabled by default and honors persistent claim',async()=>{
 let claims=0;const claimRun=async()=>{claims++;return false;};
 await benchmark({env:{},claimRun});assert.equal(claims,0);
 await benchmark({env,claimRun});assert.equal(claims,1);
});
test('foreign owner clip is not downloaded',async()=>{
 const logs=[];await benchmark({env,claimRun:async()=>true,twitch:{
 listRecentArchivedVods:async()=>({ownerId:'123',videos:[{id:'456',user_id:'123'}]}),
 listClipsForVod:async()=>[{id:'other',video_id:'456',broadcaster_id:'999',duration:30}],
 waitForClipDownload:()=>{throw Error('must not download');}
 },logger:{info:x=>logs.push(JSON.parse(x))}});
 assert.equal(logs[0].state,'no_eligible_owned_clip');assert.equal(logs[0].published,false);
});
test('reverified source ownership mismatch stops benchmark',async()=>{
 const logs=[];const c={id:'owned',video_id:'456',broadcaster_id:'123',duration:12};
 await benchmark({env,claimRun:async()=>true,twitch:{
 listRecentArchivedVods:async()=>({ownerId:'123',videos:[{id:'456',user_id:'123'}]}),
 listClipsForVod:async()=>[c],getClip:async()=>({...c,broadcaster_id:'999'})
 },logger:{info:x=>logs.push(JSON.parse(x))}});
 assert.equal(logs[0].reason,'ownership_changed');
});
test('real synthetic fixture compares and decodes both renderers, cleans temporary media and never publishes',async(t)=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-benchmark-ci-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const fixture=path.join(root,'fixture.mp4');
 await exec(binary,['-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=12:duration=12','-f','lavfi','-i','sine=frequency=440:duration=12','-c:v','libx264','-threads','1','-c:a','aac',fixture],{timeout:60000});
 const c={id:'owned',video_id:'456',broadcaster_id:'123',duration:12},logs=[];
 await benchmark({env,root,binary,video,claimRun:async()=>true,twitch:{
 listRecentArchivedVods:async()=>({ownerId:'123',videos:[{id:'456',user_id:'123'}]}),
 listClipsForVod:async()=>[c],getClip:async()=>c,waitForClipDownload:async()=>({landscape_download_url:'fixture'}),
 downloadClip:async(u,p,opts)=>{assert.equal(opts.maxBytes,80*1024*1024);await fs.copyFile(fixture,p);}
 },logger:{info:x=>logs.push(JSON.parse(x))}});
 assert.deepEqual(logs.map(x=>x.state),['source_verified','native_render_verified','verified_owned_media_render']);
 assert.equal(logs.at(-1).state,'verified_owned_media_render');assert.equal(logs.at(-1).nativeWidth,720);assert.equal(logs.at(-1).nativeHeight,1280);
 assert.equal(logs.at(-1).nativeDuration,12);assert.equal(logs.at(-1).legacyDuration,12);
 assert.ok(logs.at(-1).nativeBytes>0&&logs.at(-1).legacyBytes>0);assert.match(logs.at(-1).sha256,/^[a-f0-9]{64}$/);
 assert.equal(logs.at(-1).published,false);assert.equal(logs.at(-1).visionCalls,0);
 assert.deepEqual(await fs.readdir(root),['fixture.mp4']);
});


test('adaptive historical search scans beyond four archives',async()=>{
 const logs=[];let checked=0;
 const videos=Array.from({length:15},(_,i)=>({id:String(i+1),user_id:'123'}));
 const c={id:'later-owned',video_id:'8',broadcaster_id:'123',duration:30};
 await benchmark({env,claimRun:async()=>true,twitch:{
 listRecentArchivedVods:async()=>({ownerId:'123',videos}),
 listClipsForVod:async(v)=>{checked++;return v.id==='8'?[c]:[];},
 getClip:async()=>({...c,broadcaster_id:'999'})
 },logger:{info:x=>logs.push(JSON.parse(x))}});
 assert.equal(checked,8);assert.equal(logs[0].reason,'ownership_changed');
});
test('stored verified references are rechecked before historical queries, excluding owner-excluded drafts',async()=>{
 const logs=[],checked=[];
 const verified={id:'known',video_id:'456',broadcaster_id:'123',duration:12};
 await benchmark({env,claimRun:async()=>true,store:{listDrafts:async()=>[
 {status:'excluded_by_owner',vodId:'999'},
 {vodId:'999',twitchClipId:'excluded',twitchBroadcasterId:'123',visualGameplayVerification:{verified:true}},
 {vodId:'456',twitchClipId:'stale',twitchBroadcasterId:'123',visualGameplayVerification:{verified:true}},
 {vodId:'456',twitchClipId:'known',twitchBroadcasterId:'123',visualGameplayVerification:{verified:true}}
 ]},twitch:{
 listRecentArchivedVods:async()=>({ownerId:'123',videos:[]}),
 getClip:async(id)=>{checked.push(id);if(id==='stale')throw Object.assign(Error('not found'),{status:425});return verified;}
 },root:'/nonexistent-amaana-ci-fixture',logger:{info:x=>logs.push(JSON.parse(x))}});
 assert.deepEqual(checked,['stale','known']);assert.equal(logs[0].state,'blocked');assert.equal(logs[0].reason,'media_or_runtime_error');
});
test('archive search is bounded to twelve broadcasts',async()=>{
 const logs=[];await benchmark({env,claimRun:async()=>true,twitch:{
 listRecentArchivedVods:async()=>({ownerId:'123',videos:Array.from({length:30},(_,i)=>({id:String(i+1),user_id:'123'}))}),
 listClipsForVod:async()=>[]
 },logger:{info:x=>logs.push(JSON.parse(x))}});
 assert.equal(logs[0].archivesScanned,12);assert.equal(logs[0].archivesAvailable,30);assert.equal(logs[0].returnedClips,0);
});

test('benchmark reports a precise failing stage without leaking error details',async()=>{
 const logs=[];await benchmark({env,claimRun:async()=>true,twitch:{listRecentArchivedVods:async()=>{throw Object.assign(Error('private fixture secret'),{code:'ETIMEDOUT'});}},logger:{info:x=>logs.push(JSON.parse(x))}});
 assert.equal(logs[0].stage,'archive_discovery');assert.equal(logs[0].code,'ETIMEDOUT');assert.ok(!JSON.stringify(logs).includes('private fixture secret'));
});
