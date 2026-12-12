'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {verifyPublishedMetadata,metadataMismatchFields,auditPublishedMetadata}=require('../src/seo-publication-readback');
const channelId='owned',applied={privacyStatus:'public',title:'Fortnite Battle Royale',description:'Original description',tags:['a','b'],at:'2026-12-12T04:00:00Z'};
const item={videoId:'v',source:{channelId,privacyStatus:'public'},applied};
const video={snippet:{channelId,title:applied.title,description:applied.description,tags:['b','a']},status:{privacyStatus:'public'}};
test('independent readback accepts exact copy and reordered tags, rejects mismatch and changed visibility',()=>{
 assert.equal(verifyPublishedMetadata(item,video,channelId),'verified');
 assert.equal(verifyPublishedMetadata(item,{...video,snippet:{...video.snippet,title:'Different'}},channelId),'metadata_mismatch');
 assert.equal(verifyPublishedMetadata(item,{...video,status:{privacyStatus:'private'}},channelId),'identity_or_visibility_changed');
 assert.equal(verifyPublishedMetadata({...item,source:{channelId:'foreign',privacyStatus:'public'}},video,channelId),'ineligible');
});
test('audit counts only persisted results and never writes to YouTube',async()=>{
 let reads=0,writes=0;
 const rows=[item,{...item,videoId:'v2'},{...item,videoId:'v3',source:{channelId:'foreign',privacyStatus:'public'}}];
 const store={listSeoReadbackCandidates:async(c,n)=>{assert.equal(c,channelId);assert.equal(n,10);return rows;},saveSeoReadback:async(i,c,r)=>{assert.equal(r.state,'verified');assert.equal(c,channelId);return i.videoId==='v';}};
 const youtube={getVideo:async()=>{reads++;return video;},updateVideoSeo:async()=>{writes++;throw Error('not allowed');}};
 const report=await auditPublishedMetadata({store,youtube,channelId,limit:100});
 assert.equal(report.reviewed,2);assert.equal(report.verified,1);assert.equal(reads,2);assert.equal(writes,0);
});
test('quota exhaustion stops all later reads without claiming a verification',async()=>{
 let reads=0,saved=0;
 const error=Object.assign(new Error('quotaExceeded'),{status:403,response:{status:403,data:{error:{errors:[{reason:'quotaExceeded'}]}}}});
 const store={listSeoReadbackCandidates:async()=>[item,{...item,videoId:'v2'}],saveSeoReadback:async()=>{saved++;return true;}};
 const r=await auditPublishedMetadata({store,youtube:{getVideo:async()=>{reads++;throw error;}},channelId});
 assert.equal(r.quotaBlocked,true);assert.equal(r.verified,0);assert.equal(reads,1);assert.equal(saved,0);
});

test('diagnostics distinguish title description and tags independently without relaxing verification',()=>{
 for(let mask=0;mask<8;mask++){
  const actual={...video,snippet:{...video.snippet,title:mask&1?'changed':applied.title,description:mask&2?'changed':applied.description,tags:mask&4?['changed']:['b','a']}};
  const fields=['title','description','tags'].filter((_,i)=>mask&(1<<i));
  assert.deepEqual(metadataMismatchFields(item,actual),fields);
  assert.equal(verifyPublishedMetadata(item,actual,channelId),mask?'metadata_mismatch':'verified');
 }
});
test('old mismatch is independently read and persisted with diagnostic fields',async()=>{
 let receipt;
 const old={...item,applied:{...applied,readback:{state:'metadata_mismatch'}}};
 const store={listSeoReadbackCandidates:async()=>[old],saveSeoReadback:async(i,c,r)=>{assert.equal(i,old);receipt=r;return true;}};
 const r=await auditPublishedMetadata({store,youtube:{getVideo:async()=>({...video,snippet:{...video.snippet,tags:['changed']}})},channelId});
 assert.equal(r.mismatch,1);assert.deepEqual(receipt.mismatchFields,['tags']);assert.equal(receipt.diagnosticVersion,3);assert.equal(receipt.tagDrift,'mixed');
});
