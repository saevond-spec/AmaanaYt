'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {stageCachedDescriptions}=require('../src/seo-cached-staging');
const channelId='UC8C-RJ78JgAYHcNzptz2r7w',videoId='abcdefghijk';
const first='Here is a longer account of the session and some of our experiences during the evening.';
const topic='ARC Raiders extraction takes us through the northern sector with our squad before the final encounter.';
const source={channelId,privacyStatus:'public',title:'ARC Raiders extraction',description:first+'\n\n'+topic,tags:['ARC Raiders','@saevond']};
const state={channelId,completed:true,enabled:true,youtubeDataApiBlockedUntil:'2099-01-01T00:00:00Z'};
const env={SEO_AUTO_PUBLISH:'true',AMAANA_FULL_PUBLIC_DRAIN:'true'};
function fixture(){
 let writes=0;
 const store={countPublicSeoVideos:async()=>1,listPublicSeoMetadata:async()=>[{videoId,title:source.title,description:source.description}],
 listLocalDescriptionCandidates:async()=>[{videoId,source}],stageLocalDescriptionPackage:async(item,id,pkg)=>{
  assert.equal(id,channelId);assert.equal(item.videoId,videoId);assert.equal(pkg.description,topic+'\n\n'+first);
  assert.equal(pkg.localDescriptionOnly,true);writes++;return true;
 }};
 return {store,state,env,logger:{},writes:()=>writes};
}
test('local staging works during quota hold without YouTube, model or publication access',async()=>{
 const f=fixture(),r=await stageCachedDescriptions(f);
 assert.equal(r.staged,1);assert.equal(f.writes(),1);assert.equal(r.additionalYoutubeApiCalls,0);assert.equal(r.publication,false);
});
test('paused, foreign and incomplete catalogs never stage',async()=>{
 for(const change of [{enabled:false},{channelId:'foreign'},{completed:false}]){
  const f=fixture();assert.equal((await stageCachedDescriptions({...f,state:{...state,...change}})).staged,0);assert.equal(f.writes(),0);
 }
 const f=fixture();f.store.countPublicSeoVideos=async()=>2;
 assert.equal((await stageCachedDescriptions(f)).state,'catalog_unverified');assert.equal(f.writes(),0);
});
test('duplicate metadata and unverified source remain held',async()=>{
 const f=fixture();f.store.countPublicSeoVideos=async()=>2;
 f.store.listPublicSeoMetadata=async()=>[{videoId,title:source.title,description:source.description},{videoId:'bcdefghijkl',title:source.title,description:source.description}];
 const r=await stageCachedDescriptions(f);assert.equal(r.staged,0);assert.equal(r.rejectedByReason.metadata_conflict,1);
});
