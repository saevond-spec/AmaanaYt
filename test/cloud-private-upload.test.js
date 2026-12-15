'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {approvedSource,stageCloudUpload}=require('../src/cloud-private-upload');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
const candidate={videoId:'Abcdef12345',revision:'r1',contentHash:'a'.repeat(64)};
const entry={videoId:candidate.videoId,contentHash:candidate.contentHash,ownerAttestsOriginal:true,madeForKids:false,title:'Gameplay highlight',description:'Original owner footage'};
const env={AMAANA_CLOUD_PRIVATE_UPLOAD_ENABLED:'true',AMAANA_CLOUD_APPROVED_ORIGINALS:JSON.stringify([entry])};
function fixture(){
 let claimed=false,uploads=0,drafts=[],states=[];
 const store={claimCloudUpload:async(key,value)=>{assert.equal(key,candidate.contentHash);if(claimed)return false;claimed=true;states.push(value);return true;},saveCloudUpload:async(key,value)=>states.push(value),addDraft:async d=>drafts.push(d)};
 const youtube={getVideoVisibility:async id=>({id,snippet:{channelId:CHANNEL},status:{privacyStatus:id===candidate.videoId?'public':'private'}}),uploadPrivate:async args=>{uploads++;assert.equal(args.expectedChannelId,CHANNEL);return {id:'Zbcdef12345'};}};
 return {opts:{candidate,env,store,youtube,integrity:{...candidate,storageBytesVerified:true},render:{decoded:true,width:1080,height:1920},output:'/tmp/test.mp4',canRender:()=>true},uploads:()=>uploads,drafts,states};
}
test('exact owner manifest is required, not merely a cloud filename',()=>{
 assert.ok(approvedSource(env,candidate));
 for(const e of [{...entry,ownerAttestsOriginal:false},{...entry,madeForKids:undefined},{...entry,contentHash:'b'.repeat(64)}])assert.equal(approvedSource({...env,AMAANA_CLOUD_APPROVED_ORIGINALS:JSON.stringify([e])},candidate),null);
 assert.equal(approvedSource({},candidate),null);
 assert.equal(approvedSource({...env,AMAANA_CLOUD_APPROVED_ORIGINALS:JSON.stringify([entry,entry])},candidate),null);
});
test('verified private upload is staged once with no automatic public visibility change',async()=>{
 const f=fixture();assert.equal((await stageCloudUpload(f.opts)).state,'verified_private');
 assert.equal((await stageCloudUpload(f.opts)).state,'existing_upload_intent');assert.equal(f.uploads(),1);
 assert.equal(f.drafts[0].status,'awaiting_owner_approval');assert.equal(f.states.at(-1).state,'verified_private');
});
test('wrong source or failed media check blocks upload',async()=>{
 const f=fixture();f.opts.youtube.getVideoVisibility=async id=>({id,snippet:{channelId:'wrong'},status:{privacyStatus:'public'}});
 assert.equal((await stageCloudUpload(f.opts)).state,'source_identity_unverified');
 f.opts.integrity.storageBytesVerified=false;
 assert.equal((await stageCloudUpload(f.opts)).state,'upload_preflight_failed');assert.equal(f.uploads(),0);
});
test('lost upload result is held without blind retry',async()=>{
 const f=fixture();f.opts.youtube.uploadPrivate=async()=>{throw Error('timeout');};
 assert.equal((await stageCloudUpload(f.opts)).state,'upload_uncertain');
 assert.equal((await stageCloudUpload(f.opts)).state,'existing_upload_intent');
 assert.equal(f.states.at(-1).state,'upload_uncertain');assert.equal(f.drafts.length,0);
});
test('foreign or public destination is never accepted as verified private',async()=>{
 const f=fixture();f.opts.youtube.getVideoVisibility=async id=>({id,snippet:{channelId:CHANNEL},status:{privacyStatus:'public'}});
 assert.equal((await stageCloudUpload(f.opts)).state,'upload_uncertain');assert.equal(f.uploads(),1);assert.equal(f.drafts.length,0);
 assert.equal(f.states.at(-1).youtubeVideoId,'Zbcdef12345');
});
