'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {selectLensHandoff}=require('../src/lens-cloud-handoff');
const now=Date.parse('2026-12-21T12:30:00Z'),id='Abcdef12345';
const candidate={videoId:id,contentHash:'a'.repeat(64)};
const receipt={videoId:id,checkedAt:new Date(now-1000).toISOString(),sourcePlatform:'youtube',state:'provider_visual_candidate_review_required',providerReportedVisualEvidence:true,sourceMediaVerified:false,exactTimestampsVerified:false,exceptionalGameplayVerified:false,publication:false,providerCalls:1,confidence:.93,type:'clutch',startSeconds:10,endSeconds:25,phases:[{phase:'setup',estimatedSourceSeconds:11,evidence:'Enemy approaches the doorway',confidence:.9},{phase:'event',estimatedSourceSeconds:15,evidence:'Player ducks behind the crate',confidence:.93},{phase:'payoff',estimatedSourceSeconds:23,evidence:'Opponent retreats from the doorway',confidence:.91}]};
test('accepts exactly one matching authorized source as review lead only',()=>{
 const result=selectLensHandoff(receipt,[{...candidate,videoId:'Zbcdef12345'},candidate],now);
 assert.deepEqual(result.range,{startSeconds:10,endSeconds:25,type:'clutch'});
 assert.equal(result.candidate,candidate);
 assert.equal(result.sourceMediaVerified,false);assert.equal(result.publication,false);
});
test('rejects missing, stale, future, wrong-platform and invalid source receipts',()=>{
 for(const x of [null,{...receipt,checkedAt:new Date(now-86400001).toISOString()},{...receipt,checkedAt:new Date(now+1).toISOString()},{...receipt,sourcePlatform:'twitch'},{...receipt,videoId:'Zbcdef12345'},{...receipt,endSeconds:100},{...receipt,confidence:.84},{...receipt,state:'provider_rejected'}])assert.equal(selectLensHandoff(x,[candidate],now),null);
});
test('rejects duplicate, unknown or unhashable sources',()=>{
 for(const xs of [[],[candidate,candidate],[{...candidate,contentHash:'bad'}]])assert.equal(selectLensHandoff(receipt,xs,now),null);
});
test('rejects self-attested verification or publication',()=>{
 for(const key of ['sourceMediaVerified','exactTimestampsVerified','exceptionalGameplayVerified','publication'])assert.equal(selectLensHandoff({...receipt,[key]:true},[candidate],now),null);
});
test('rejects weak, duplicate or unordered temporal evidence',()=>{
 const phases=receipt.phases;
 for(const invalid of [[...phases.slice(0,2)], [phases[0],{...phases[1],estimatedSourceSeconds:10},phases[2]],[phases[0],{...phases[1],evidence:phases[0].evidence},phases[2]],[phases[0],{...phases[1],confidence:.3},phases[2]]])assert.equal(selectLensHandoff({...receipt,phases:invalid},[candidate],now),null);
});
test('inbox consumes matched lead without overriding resource or publication gates',async()=>{
 const {createCloudInbox}=require('../src/cloud-original-inbox');
 const other='Zbcdef12345';
 const file=videoId=>({'.tag':'file',name:videoId+'.mp4',path_lower:'/originals/'+videoId.toLowerCase()+'.mp4',id:'id:'+videoId,rev:'rev1',size:1024,content_hash:'a'.repeat(64)});
 const env={AMAANA_CLOUD_ORIGINALS_ENABLED:'true',AMAANA_DROPBOX_APP_KEY:'test',AMAANA_DROPBOX_APP_SECRET:'test',AMAANA_DROPBOX_REFRESH_TOKEN:'test',AMAANA_DROPBOX_APP_FOLDER_CONFIRMED:'true',AMAANA_CLOUD_INTEGRITY_PROBE_ENABLED:'true',AMAANA_CLOUD_RENDER_PROBE_ENABLED:'true'};
 let reads=0,claims=0,saved=null,calls=0;
 const store={getSeoVideo:async()=>({source:{channelId:'UC8C-RJ78JgAYHcNzptz2r7w',privacyStatus:'public'}}),getCloudIntegrityReport:async()=>null,getLensDirectReview:async()=>{reads++;return receipt;},claimCloudIntegrityProbe:async()=>{claims++;return true;},saveCloudInboxReport:async r=>{saved=r;}};
 const fetcher=async url=>{calls++;return {ok:true,json:async()=>url.endsWith('/token')?{access_token:'test',expires_in:3600}:{entries:[file(other),file(id)],has_more:false}};};
 const result=await createCloudInbox({store,env,fetcher,video:{},canRender:()=>false,clock:()=>now,logger:{}}).run();
 assert.equal(reads,1);assert.equal(claims,0);assert.equal(calls,2);
 assert.equal(result.lensHandoff.state,'review_lead_received');assert.equal(result.lensHandoff.integrityOutcome,'render_resource_gate_closed');
 assert.equal(saved.lensHandoff.sourceMediaVerified,false);assert.equal(saved.publication,false);
 const privateResult=await createCloudInbox({store,env:{...env,AMAANA_CLOUD_PRIVATE_UPLOAD_ENABLED:'true'},fetcher,video:{},canRender:()=>false,clock:()=>now,logger:{}}).run();
 assert.equal(reads,1);assert.equal(privateResult.lensHandoff,undefined);assert.equal(privateResult.publication,false);
});
