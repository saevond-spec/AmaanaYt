'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {verifyPublishedMetadata,auditPublishedMetadata}=require('../src/seo-publication-readback');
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
