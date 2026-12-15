'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {CHANNEL}=require('../src/channel-growth-tracking');
const {TYPE,parseReachCsv,safeDownloadUrl,collectReach}=require('../src/bloom-reach-report');
const header='date,channel_id,video_id,video_thumbnail_impressions,video_thumbnail_impressions_ctr';
const row=(id,n,ctr,date='2026-12-12',channel=CHANNEL)=>[date,channel,id,n,ctr].join(',');
const csv=(...rows)=>[header,...rows].join('\n');
test('reach report preserves source CTR scale, impression weighting and empty metric semantics',()=>{
 const r=parseReachCsv(csv(row('abcdefghijk',100,4),row('bcdefghijkl',300,8)));
 assert.equal(r.impressions,400);assert.equal(r.reportedWeightedCtrValue,7);
 assert.equal(r.ctrUnit,'provider_csv_scale_unconverted');assert.equal(r.topVideos[0].videoId,'bcdefghijkl');
 assert.equal(parseReachCsv(csv(row('abcdefghijk',100,''))).reportedWeightedCtrValue,null);
 assert.equal(parseReachCsv(header),null);
});
test('reach parser rejects foreign channel, duplicate rows, mixed dates and malformed metrics',()=>{
 for(const bad of [csv(row('abcdefghijk',2,3,'2026-12-12','foreign')),csv(row('abcdefghijk',2,3),row('abcdefghijk',2,3)),csv(row('abcdefghijk',2,3),row('bcdefghijkl',4,2,'2026-12-13')),csv(row('abcdefghijk',2,101)),csv(row('abcdefghijk',-2,1))])assert.throws(()=>parseReachCsv(bad));
 for(const url of ['http://youtubereporting.googleapis.com/v1/media/a','https://evil.example/v1/media/a','https://youtubereporting.googleapis.com:444/v1/media/a'])assert.throws(()=>safeDownloadUrl(url));
});
test('reach job creation is bounded by durable one-time admission',async()=>{
 let created=0,claims=0;
 const client={jobs:{list:async()=>({data:{jobs:[]}}),create:async()=>{created++;return {data:{id:'job',reportTypeId:TYPE}};}},reportTypes:{list:async()=>({data:{reportTypes:[{id:TYPE}]}})}};
 const args={client,claimCreate:async()=>++claims===1,download:async()=>assert.fail('must not download')};
 assert.equal((await collectReach(args)).state,'job_created_waiting_for_report');
 assert.equal((await collectReach(args)).state,'job_creation_previously_attempted');assert.equal(created,1);
});
test('existing reach job collects a scoped official report without creating duplicate jobs',async()=>{
 const client={jobs:{list:async()=>({data:{jobs:[{id:'job',reportTypeId:TYPE}]}}),reports:{list:async()=>({data:{reports:[{id:'report',jobId:'job',startTime:'2026-12-12T08:00:00Z',endTime:'2026-12-13T08:00:00Z',downloadUrl:'https://youtubereporting.googleapis.com/v1/media/fixture'}]}})}}};
 const r=await collectReach({client,claimCreate:async()=>assert.fail('must not create'),download:async()=>csv(row('abcdefghijk',100,4))});
 assert.equal(r.state,'reported');assert.equal(r.reportingApiCalls,3);assert.equal(r.impressions,100);
 client.jobs.list=async()=>({data:{jobs:[],nextPageToken:'more'}});
 assert.equal((await collectReach({client,claimCreate:async()=>assert.fail('must not create')})).state,'job_inventory_incomplete');
});
