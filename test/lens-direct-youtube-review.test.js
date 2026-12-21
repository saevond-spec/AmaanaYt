'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {reviewEnabled,publicLeads,assess,reviewDirect}=require('../src/lens-direct-youtube-review');
const id='abcdefghijk',lead={videoId:id,startSeconds:10,endSeconds:25,type:'funny'};
const live={id,snippet:{channelId:'UC8C-RJ78JgAYHcNzptz2r7w',liveBroadcastContent:'none'},status:{privacyStatus:'public'}};
const env={AMAANA_LENS_YOUTUBE_FREE_TIER_CONFIRMED:'true',AMAANA_LENS_YOUTUBE_FREE_API_KEY:'fixture',AMAANA_LENS_YOUTUBE_FREE_MODEL:'gemini-3.1-flash-lite'};
const raw={activeGameplay:true,ordinaryGameplay:false,type:'funny',confidence:.95,phases:['setup','event','payoff'].map((phase,i)=>({phase,offsetSeconds:i*5,evidence:'distinct fixture evidence '+phase,confidence:.9}))};
test('direct review ranks public prospects only',()=>{
 assert.deepEqual(publicLeads({public:[{videoId:id,advisoryRanges:[{...lead,type:'combat'},{...lead,type:'funny'}]}],private:[{videoId:'ZYXWVUTSRQP',advisoryRanges:[lead]}]}).map(h=>h.type),['funny','combat']);
});
test('direct review rejects ordinary, unordered or out-of-range evidence',()=>{
 assert.equal(assess(raw,lead).providerReportedVisualEvidence,true);
 for(const r of [{...raw,ordinaryGameplay:true},{...raw,confidence:.2},{...raw,phases:raw.phases.reverse().slice()},{...raw,phases:[]}])assert.equal(assess(r,lead).providerReportedVisualEvidence,false);
 raw.phases.reverse();
});
test('direct public URL is bounded, uses one request, and never certifies media or exact timestamps',async()=>{
 let calls=0;
 const args={lead,live,durationSeconds:100,env,fetcher:async(url,opts)=>{calls++;assert.match(url,/generativelanguage.googleapis.com/);const body=JSON.parse(opts.body);assert.deepEqual(body.contents[0].parts[0],{fileData:{fileUri:'https://www.youtube.com/watch?v='+id},videoMetadata:{startOffset:'10s',endOffset:'25s',fps:2}});return {ok:true,json:async()=>({candidates:[{content:{parts:[{text:JSON.stringify(raw)}]}}],usageMetadata:{promptTokenCount:123}})};}};
 assert.equal(reviewEnabled({}),false);
 assert.equal((await reviewDirect({...args,env:{}})).state,'free_tier_not_confirmed');
 for(const bad of [{...live,status:{privacyStatus:'private'}},{...live,snippet:{...live.snippet,channelId:'other'}},{...live,snippet:{...live.snippet,liveBroadcastContent:'live'}}])assert.equal((await reviewDirect({...args,live:bad})).state,'source_not_eligible');
 assert.equal((await reviewDirect({...args,durationSeconds:1201})).state,'source_not_eligible');assert.equal(calls,0);
 const r=await reviewDirect(args);assert.equal(calls,1);assert.equal(r.providerReportedVisualEvidence,true);assert.equal(r.phases[1].estimatedSourceSeconds,15);assert.equal(r.sourceMediaVerified,false);assert.equal(r.exactTimestampsVerified,false);assert.equal(r.exceptionalGameplayVerified,false);assert.equal(r.publication,false);
});
