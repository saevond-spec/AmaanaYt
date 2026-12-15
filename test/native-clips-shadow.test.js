'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {execFile}=require('node:child_process'),{promisify}=require('node:util');
const exec=promisify(execFile);
const {selectHighlights,connectionOptions,openRuntime,createNativeClips}=require('../src/native-clips-shadow');
const binary=require('ffmpeg-static');
const env={AMAANA_NATIVE_CLIPS_MODE:'shadow',AMAANA_NATIVE_CLIPS_DATABASE_HOST:'ep-test.neon.tech',AMAANA_NATIVE_CLIPS_DATABASE_URL:'postgresql://amaana_clips_runtime:fake@ep-test.neon.tech/amaana_native_clips?sslmode=require'};
const logger={info(){},warn(){}};
class Pool{on(){} async query(sql){return {rows:sql.includes('current_database')?[{db:'amaana_native_clips',role:'amaana_clips_runtime',reserve_allowed:true,direct_update:false}]:[]};}async end(){}}
test('native interval selection finds optimal nonoverlapping pair',()=>{assert.deepEqual(selectHighlights([{start:5,end:25,score:.9},{start:0,end:10,score:.7},{start:10,end:20,score:.7}],30,2).map(x=>x.start),[0,10]);});
test('rejects invalid durations and scores',()=>{assert.deepEqual(selectHighlights([{start:0,end:5,score:.9},{start:0,end:10,score:2},{start:0,end:50,score:.8}],30),[]);assert.throws(()=>selectHighlights([],0));});
test('database requires restricted exact role and TLS',()=>{assert.equal(connectionOptions(env).ssl.rejectUnauthorized,true);assert.throws(()=>connectionOptions({...env,AMAANA_NATIVE_CLIPS_DATABASE_URL:env.AMAANA_NATIVE_CLIPS_DATABASE_URL.replace('amaana_clips_runtime','other')}));assert.throws(()=>connectionOptions({...env,AMAANA_NATIVE_CLIPS_DATABASE_HOST:'other.neon.tech'}));assert.throws(()=>connectionOptions({...env,AMAANA_NATIVE_CLIPS_DATABASE_URL:env.AMAANA_NATIVE_CLIPS_DATABASE_URL.replace('require','disable')}));});
test('runtime identity and budget are validated',async()=>{const r=await openRuntime(env,Pool);assert.equal(r.used,0);await r.close();class Bad extends Pool{async query(){return {rows:[{db:'wrong'}]};}}await assert.rejects(openRuntime(env,Bad));});
test('off mode never contacts database or processes media',async()=>{class No{constructor(){throw Error('must not connect');}}const r=createNativeClips({env:{},Pool:No,logger});assert.equal((await r.probe()).last,'disabled');assert.equal((await r.shadow({})).state,'disabled');});
test('database failure leaves original pipeline available',async()=>{class Bad extends Pool{async query(){throw Error('network');}}const r=createNativeClips({env,Pool:Bad,binary,logger});assert.equal((await r.probe()).ready,false);assert.equal((await r.shadow({})).state,'disabled');});
test('verified owned media produces and decodes an actual shadow MP4, no upload',async(t)=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'amaana-native-test-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 const id='11111111-1111-1111-1111-111111111111',input=path.join(root,id+'-source.mp4');
 const draft={id,sourceType:'twitch_vod',discoverySource:'twitch_community_clip',twitchBroadcasterId:'123',twitchEditorId:'123',duration:10,visualGameplayVerification:{confidence:.9}};
 await exec(binary,['-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=12','-f','lavfi','-i','sine=frequency=440','-t','10','-c:v','libx264','-threads','1','-c:a','aac',input],{timeout:60000});
 const actualVideo=require('../src/video');
 const runtime=createNativeClips({env,root,video:actualVideo,Pool,binary,verifyExisting:x=>x?.confidence===.9,logger});
 assert.equal((await runtime.probe()).ready,true);
 assert.equal((await runtime.shadow({draft:{...draft,twitchEditorId:'999'},input})).state,'unverified_source');
 assert.equal((await runtime.shadow({draft,input:path.join(root,'bad.mp4')})).state,'shadow_failed');
 const r=await runtime.shadow({draft,input});assert.equal(r.state,'render_verified');assert.equal(r.published,false);assert.ok(r.bytes>0);assert.match(r.sha256,/^[a-f0-9]{64}$/);assert.equal(runtime.status().additionalVisionCalls,0);
 assert.deepEqual(await fs.readdir(root),[path.basename(input)]);
});

test('transient startup failure retries after backoff and restores rendering readiness without restart',async()=>{
 let now=Date.parse('2026-12-15T08:00:00Z'), attempts=0;
 class Flaky extends Pool{
  constructor(){super();attempts++;}
  async query(sql){if(attempts===1)throw Error('temporary outage');return super.query(sql);}
 }
 const runtime=createNativeClips({env,Pool:Flaky,binary,logger,clock:()=>now});
 const first=await runtime.probe();assert.equal(first.ready,false);assert.equal(first.probeFailures,1);
 assert.equal((await runtime.probe()).ready,false);assert.equal(attempts,1);
 now+=5*60000;
 const results=await Promise.all(Array.from({length:20},()=>runtime.probe()));
 assert.ok(results.every(r=>r.ready===true&&r.publishing===false));assert.equal(attempts,2);
 assert.equal(runtime.status().probeFailures,0);assert.equal(runtime.status().nextProbeAt,null);
});
test('persistent failures use exponential backoff capped at an hour',async()=>{
 let now=Date.parse('2026-12-15T08:00:00Z'), attempts=0;
 class Bad extends Pool{constructor(){super();attempts++;}async query(){throw Error('offline');}}
 const runtime=createNativeClips({env,Pool:Bad,binary,logger,clock:()=>now});
 for(const delay of [5,10,20,40,60,60]){
  const result=await runtime.probe();assert.equal(result.ready,false);assert.equal(Date.parse(result.nextProbeAt)-now,delay*60000);
  const before=attempts;await runtime.probe();assert.equal(attempts,before);now+=delay*60000;
 }
 assert.equal(attempts,6);
});
