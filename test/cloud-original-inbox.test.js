'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createCloudInbox,selectCandidates,config}=require('../src/cloud-original-inbox');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w',id='Abcdef12345';
const file={'.tag':'file',name:id+'.mp4',path_lower:'/originals/'+id.toLowerCase()+'.mp4',id:'id:example',rev:'rev1',size:1024,content_hash:'a'.repeat(64)};
const env={AMAANA_CLOUD_ORIGINALS_ENABLED:'true',AMAANA_DROPBOX_APP_KEY:'fake-key',AMAANA_DROPBOX_APP_SECRET:'fake-secret',AMAANA_DROPBOX_REFRESH_TOKEN:'fake-refresh',AMAANA_DROPBOX_APP_FOLDER_CONFIRMED:'true'};
test('inbox requires explicit isolated configuration and rejects paths outside Originals',()=>{
 assert.equal(config({}),null);
 assert.throws(()=>config({...env,AMAANA_DROPBOX_APP_FOLDER_CONFIRMED:'false'}));
 assert.equal(selectCandidates([file]).length,1);
 for(const x of [{...file,path_lower:'/other/'+file.name.toLowerCase()},{...file,size:129*1024*1024},{...file,content_hash:'invalid'},{...file,name:'archive.zip'},{...file,'.tag':'folder'}])assert.equal(selectCandidates([x]).length,0);
 assert.equal(selectCandidates([file,file]).length,0);
});
function fixture({connected=true,hasMore=false,owner=CHANNEL}={}){
 let calls=[],saved=null;
 const store={getSeoVideo:async()=>({source:{channelId:owner,privacyStatus:'public'}}),saveCloudInboxReport:async x=>{saved=x}};
 const fetcher=async(url,opts)=>{calls.push(url);assert.equal(opts.redirect,'error');return {ok:true,json:async()=>url.endsWith('/token')?{access_token:'test',expires_in:3600}:{entries:[file],has_more:hasMore,cursor:'same'}}};
 const worker=createCloudInbox({store,env:connected?env:{},fetcher,clock:()=>100000000,logger:{}});
 return {worker,calls,saved:()=>saved};
}
test('disabled lane does not make network requests',async()=>{
 const f=fixture({connected:false});assert.equal((await f.worker.run()).state,'disabled');assert.equal(f.calls.length,0);
});
test('bounded inbox lists only authorized candidate metadata, never publishes or downloads',async()=>{
 const f=fixture();const report=await f.worker.run();
 assert.equal(report.state,'inbox_observed');assert.equal(report.cachedOwnedCandidates,1);
 assert.equal(report.sourceBytesVerified,false);assert.equal(report.publication,false);assert.equal(report.additionalYoutubeApiCalls,0);
 assert.equal(f.saved().candidates[0].videoId,id);assert.equal(f.calls.length,2);
 assert.equal(JSON.stringify(report).includes('id:example'),false);
 assert.equal((await f.worker.run()).state,'not_due');
});
test('foreign source and invalid continuation cannot create usable candidates',async()=>{
 const f=fixture({owner:'foreign'});assert.equal((await f.worker.run()).cachedOwnedCandidates,0);
 const g=fixture({hasMore:true});assert.equal((await g.worker.run()).state,'unavailable');assert.equal(g.saved(),null);
});

test('missing Originals falls back only to direct files in confirmed dedicated app root',async()=>{
 const paths=[],rootFile={...file,path_lower:'/'+file.name.toLowerCase()};
 const store={getSeoVideo:async()=>({source:{channelId:CHANNEL,privacyStatus:'public'}}),saveCloudInboxReport:async r=>{assert.equal(r.candidates[0].sourceFolder,'app_root');}};
 const fetcher=async(url,opts)=>{
  if(url.endsWith('/token'))return {ok:true,json:async()=>({access_token:'test',expires_in:3600})};
  const body=JSON.parse(opts.body);paths.push(body.path);assert.equal(body.recursive,false);
  if(body.path==='/Originals')return {ok:false,status:409,json:async()=>({error:{'.tag':'path',path:{'.tag':'not_found'}}})};
  return {ok:true,json:async()=>({entries:[rootFile,{...rootFile,path_lower:'/other/'+file.name.toLowerCase()}],has_more:false})};
 };
 const r=await createCloudInbox({store,env,fetcher,logger:{}}).run();
 assert.deepEqual(paths,['/Originals','']);assert.equal(r.sourceFolder,'app_root');assert.equal(r.cachedOwnedCandidates,1);assert.equal(r.publication,false);
 assert.equal(selectCandidates([rootFile]).length,0);assert.equal(selectCandidates([rootFile],'/other').length,0);
});

test('empty Originals checks exact direct app-root files without accessing other folders',async()=>{
 const paths=[],rootFile={...file,path_lower:'/'+file.name.toLowerCase()};
 const store={getSeoVideo:async()=>({source:{channelId:CHANNEL,privacyStatus:'public'}}),saveCloudInboxReport:async()=>{}};
 const fetcher=async(url,opts)=>{
  if(url.endsWith('/token'))return {ok:true,json:async()=>({access_token:'test',expires_in:3600})};
  const body=JSON.parse(opts.body);paths.push(body.path);assert.equal(body.recursive,false);
  return {ok:true,json:async()=>({entries:body.path==='/Originals'?[]:[rootFile],has_more:false})};
 };
 const r=await createCloudInbox({store,env,fetcher,logger:{}}).run();
 assert.deepEqual(paths,['/Originals','']);assert.equal(r.rootFallbackChecked,true);
 assert.equal(r.sourceFolder,'app_root');assert.equal(r.cachedOwnedCandidates,1);assert.equal(r.publication,false);
});
