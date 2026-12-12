'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {validBytes,validEvidence,createArtifactStore}=require('../src/approved-short-artifact');
const HASH='47053ed9ec05cf59368e54c2e947090ab1cbfe66177c08aa8a24023bb090b80b';
const e={sha256:HASH,duration:13.01,owner:'123',plan:{draftId:'draft',clipId:'Clip',eventType:'fight',start:5,end:18}};
test('artifact validation rejects arbitrary bytes and wrong source evidence',()=>{
 assert.equal(validEvidence(e),true);
 assert.equal(validBytes(Buffer.alloc(1241497)),false);
 for(const change of [{sha256:'wrong'},{duration:14},{owner:'foreign'},{plan:{...e.plan,end:19}},{plan:{...e.plan,eventType:'clutch'}}])assert.equal(validEvidence({...e,...change}),false);
});
test('artifact storage refuses mismatched database permissions and always closes',async()=>{
 let closed=0,reads=0;
 const env={AMAANA_NATIVE_CLIPS_DATABASE_URL:'postgresql://amaana_clips_runtime:x@ep-test.neon.tech/amaana_native_clips?sslmode=require',AMAANA_NATIVE_CLIPS_DATABASE_HOST:'ep-test.neon.tech'};
 class Pool{async query(){reads++;return {rows:[{db:'amaana_native_clips',role:'amaana_clips_runtime',readable:true,insertable:true,updateable:true,deletable:false}]};}async end(){closed++;}}
 await assert.rejects(createArtifactStore({env,Pool}).load(),/permissions mismatch/);
 assert.equal(reads,1);assert.equal(closed,1);
});
