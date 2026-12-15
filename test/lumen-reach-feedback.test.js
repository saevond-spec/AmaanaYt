'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {TARGET,parseReachReport,summarizeReach,runLumenReachFeedback,readBoundedCsv}=require('../src/lumen-reach-feedback');
const header='date,channel_id,video_id,video_thumbnail_impressions,video_thumbnail_impressions_ctr';
const id='abcdefghijk',id2='lmnopqrstuv';
const csv=[header,'20261214,'+TARGET+','+id+',1000,4','20261214,'+TARGET+','+id2+',3000,8','20261214,other,'+id+',99999,99','20261214,'+TARGET+',xxxxxxxxxxx,100,10'].join('\n');
test('Lumen reads only accepted owned video rows and calculates weighted native CTR',()=>{
 const rows=parseReachReport(csv,[id,id2]);
 assert.equal(rows.length,2);assert.equal(rows[0].date,'2026-12-14');
 const result=summarizeReach(rows);assert.equal(result.impressions,4000);assert.equal(result.weightedProviderCtr,7);
 assert.equal(result.causalLiftVerified,false);assert.equal(result.variantAttributionVerified,false);
 assert.throws(()=>parseReachReport(csv+'\n20261214,'+TARGET+','+id+',1,2',[id]),/Duplicate/);
 assert.throws(()=>parseReachReport(header+'\n20260231,'+TARGET+','+id+',1,2',[id]),/Invalid reach metrics/);
 assert.equal(summarizeReach(parseReachReport(header+'\n20261214,'+TARGET+','+id+',0,',[id])).weightedProviderCtr,null);
});
test('Lumen persists genuine provider rows only after daily reservation',async()=>{
 let allowed=true,calls=0,saves=0;
 const store={listLumenReachTargets:async()=>[id,id2],claimLumenReachRun:async()=>allowed,saveLumenReachRows:async(channel,rows,reportId)=>{saves++;assert.equal(channel,TARGET);assert.equal(reportId,'report-1');assert.equal(rows.length,2);return 2;}};
 const youtube={lumenReachReport:async()=>{calls++;return {state:'ready',date:'2026-12-14',reportId:'report-1',csv};}};
 const args={store,youtube,channelId:TARGET,now:()=>Date.parse('2026-12-15T12:00:00Z')};
 assert.equal((await runLumenReachFeedback({...args,channelId:'foreign'})).state,'unavailable');
 const r=await runLumenReachFeedback(args);assert.equal(r.state,'observed');assert.equal(r.saved,2);assert.equal(r.impressions,4000);
 allowed=false;assert.equal((await runLumenReachFeedback(args)).state,'daily_budget');assert.equal(calls,1);assert.equal(saves,1);
});
test('Lumen reach parser rejects unexpected schema and bounded report overflow',async()=>{
 assert.throws(()=>parseReachReport('other,value\n1,2',[id]),/schema/);
 const response=new Response(csv);
 assert.equal(await readBoundedCsv(response),csv);
 await assert.rejects(readBoundedCsv(new Response('x'.repeat(2*1024*1024+1))),/byte budget/);
});

test('Lumen samples watch time once, separately from thumbnail attribution',async()=>{
 let calls=0;
 const store={listLumenReachTargets:async()=>[id,id2],claimLumenReachRun:async()=>true,saveLumenReachRows:async(channel,rows)=>{
  assert.equal(rows.filter(r=>r.watchTime).length,1);assert.equal(rows.find(r=>r.watchTime).videoId,id2);return rows.length;
 }};
 const youtube={lumenReachReport:async()=>({state:'ready',date:'2026-12-14',reportId:'report-1',csv}),lumenReachWatchTime:async(videoId,date)=>{
  calls++;assert.equal(videoId,id2);assert.equal(date,'2026-12-14');return {views:30,watchTimeMinutes:60,averageViewDurationSeconds:120,scope:'all_traffic'};
 }};
 const r=await runLumenReachFeedback({store,youtube,channelId:TARGET});
 assert.equal(calls,1);assert.equal(r.watchTimeSamples,1);assert.equal(r.variantAttributionVerified,false);
});
