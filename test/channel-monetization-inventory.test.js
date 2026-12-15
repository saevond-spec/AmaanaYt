'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createChannelMonetizationInventory } = require('../src/channel-monetization-inventory');

async function exerciseInventory(assert,create){
  const target='UC8C-RJ78JgAYHcNzptz2r7w',channel={id:target,uploads:'UU-test'},a='aaaaaaaaaaa',b='bbbbbbbbbbb',c='ccccccccccc',d='ddddddddddd';
  let state=null,t=1_800_000_000_000,fail=false,calls=0;
  const clone=x=>JSON.parse(JSON.stringify(x));
  const store={async getMonetizationInventory(){return state&&clone(state);},async saveMonetizationInventory(x){state=clone(x);}};
  const youtube={async uploadsPage(_p,token){calls++;if(fail)throw Error('temporary');return token?{ids:[c,d],nextPageToken:null}:{ids:[a,b],nextPageToken:'p2'};},async videoMetadata(ids){return ids.filter(id=>id!==d).map(id=>({id,snippet:{channelId:target},status:{privacyStatus:id===c?'private':'public'}}));}};
  const make=()=>create({store,youtube,callApi:fn=>fn(),now:()=>t});
  const broadcast={id:a,snippet:{channelId:target},status:{privacyStatus:'public'},monetizationDetails:{eligibleForAdsMonetization:true,adsMonetizationStatus:'on'}};
  let w=make();
  await assert.rejects(()=>w.step({id:'other',uploads:'x'}),/mismatch/);assert.equal(calls,0);
  await w.step(channel,[broadcast],[a]);let s=await w.status();
  assert.equal(s.monetized,1);assert.equal(s.unverified,1);assert.equal(s.coveragePercent,null);assert.equal(state.cursor,'p2');assert.equal(s.newlyMonetized,1);
  t+=300_000;w=make();await w.step(channel,[broadcast]);s=await w.status();
  assert.equal(s.inventoryComplete,true);assert.equal(s.totalDiscovered,4);assert.equal(s.nonpublic,1);assert.equal(s.visibilityUnknown,1);assert.equal(s.coveragePercent,null);
  t+=300_000;await w.step(channel,[broadcast]);assert.equal(calls,2);
  w.requestFullScan();fail=true;await assert.rejects(()=>w.step(channel,[broadcast]),/temporary/);
  assert.equal(state.cursor,null);assert.equal(state.error,'inventory_page_failed');assert.ok(state.nextAt>t);
  fail=false;t+=300_000;await w.step(channel,[broadcast]);assert.equal(state.cursor,'p2');
  t+=300_000;await w.step(channel,[]);s=await w.status();assert.equal(s.totalDiscovered,4);
  t+=86_400_001;s=await w.status();assert.equal(s.monetized,0);assert.equal(s.unverified,2);
}

test('inventory resumes, deduplicates, backs off and expires evidence',()=>exerciseInventory(assert,createChannelMonetizationInventory));

test('Studio action queue separates verified off from unknown and excludes confirmed on, restricted and nonpublic',async()=>{
 const t=1800000000000,target='UC8C-RJ78JgAYHcNzptz2r7w';
 const state={version:1,channelId:target,mode:'idle',lastComplete:new Date(t).toISOString(),videos:{
 aaaaaaaaaaa:{privacy:'public',monetization:'off',checkedAt:t,title:'Eligible'},
 bbbbbbbbbbb:{privacy:'public',monetization:'on',checkedAt:t},
 ccccccccccc:{privacy:'public',monetization:'ineligible',checkedAt:t},
 ddddddddddd:{privacy:'public',monetization:'on',checkedAt:t-86400001},
 eeeeeeeeeee:{privacy:'public'},
 fffffffffff:{privacy:'private',monetization:'off',checkedAt:t},
 ggggggggggg:{privacy:'unlisted'},
 hhhhhhhhhhh:{privacy:'unknown'}
 }};
 const w=createChannelMonetizationInventory({store:{getMonetizationInventory:async()=>state},youtube:{},callApi:f=>f(),now:()=>t});
 const first=await w.studioQueue({limit:1});
 assert.equal(first.total,3);assert.equal(first.nextOffset,1);
 assert.equal(first.items[0].state,'verified_eligible_off');
 assert.equal(first.items[0].studioUrl,'https://studio.youtube.com/video/aaaaaaaaaaa/edit');
 assert.equal(first.automaticStudioWrites,false);
 const rest=await w.studioQueue({offset:1,limit:50});
 assert.equal(rest.nextOffset,null);
 assert.deepEqual(rest.items.map(x=>x.state),['verification_required','verification_required']);
 assert.equal(rest.shortsRevenueStatus,'unverified');
 assert.equal((await w.status()).coveragePercent,null);
});

test('archived broadcast activation is owned, eligible, public, bounded and read back',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w',channel={id:target,uploads:'UU-test'};
 let t=1800000000000,state=null,writes=0,reads=0,confirmed=false;
 const clone=x=>JSON.parse(JSON.stringify(x));
 const b=(id,privacy='public',eligible=true,owner=target)=>({id,etag:'version',snippet:{channelId:owner,title:'Archive'},status:{privacyStatus:privacy,lifeCycleStatus:'complete'},monetizationDetails:{eligibleForAdsMonetization:eligible,adsMonetizationStatus:'off'}});
 const a=b('aaaaaaaaaaa'),d=b('ddddddddddd'),p=b('ppppppppppp','private'),q=b('qqqqqqqqqqq','public',false),x=b('xxxxxxxxxxx','public',true,'other');
 const store={getMonetizationInventory:async()=>state&&clone(state),saveMonetizationInventory:async s=>{state=clone(s);}};
 const youtube={uploadsPage:async()=>({ids:[a.id,d.id,p.id,q.id]}),videoMetadata:async ids=>ids.map(id=>({id,snippet:{channelId:target},status:{privacyStatus:id===p.id?'private':'public'}})),
 completedBroadcastPage:async()=>({items:[a,d,p,q,x]}),
 getBroadcastMonetization:async id=>{reads++;const row=id===a.id?a:d;return {...row,monetizationDetails:{...row.monetizationDetails,adsMonetizationStatus:confirmed&&id===a.id?'on':'off'}};},
 enableArchivedBroadcastAds:async (row,owner)=>{assert.equal(owner,target);assert.equal(row.id,a.id);writes++;confirmed=true;}};
 const w=createChannelMonetizationInventory({store,youtube,callApi:f=>f(),now:()=>t});
 await w.step(channel);let s=await w.status();
 assert.equal(writes,1);assert.equal(reads,2);assert.equal(s.archiveScan.verifiedEnabled,1);
 assert.equal(s.newlyMonetized,1);assert.equal(s.eligibleOff,1);assert.equal(s.restricted,1);
 assert.equal(state.videos[x.id],undefined);
 await w.step(channel);assert.equal(writes,1);
});
test('archive write without positive readback is not a monetization receipt',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w',channel={id:target,uploads:'UU-test'},id='aaaaaaaaaaa',t=1800000000000;
 let state=null,writes=0;
 const b={id,etag:'v',snippet:{channelId:target},status:{privacyStatus:'public',lifeCycleStatus:'complete'},monetizationDetails:{eligibleForAdsMonetization:true,adsMonetizationStatus:'off'}};
 const w=createChannelMonetizationInventory({store:{getMonetizationInventory:async()=>state,saveMonetizationInventory:async s=>{state=s;}},now:()=>t,callApi:f=>f(),youtube:{uploadsPage:async()=>({ids:[id]}),videoMetadata:async()=>[b],completedBroadcastPage:async()=>({items:[b]}),getBroadcastMonetization:async()=>b,enableArchivedBroadcastAds:async()=>{writes++;}}});
 await w.step(channel);
 const s=await w.status();assert.equal(writes,1);assert.equal(s.archiveScan.verifiedEnabled,0);assert.equal(s.newlyMonetized,0);assert.equal(s.eligibleOff,1);assert.equal(s.archiveScan.errors,1);
});

test('archive discovery batches three pages, checkpoints cursor and avoids repeated full scans',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w',channel={id:target,uploads:'UU-test'};
 let t=1800000000000,state=null,calls=[],fail=true,writes=0;
 const clone=x=>JSON.parse(JSON.stringify(x));
 const store={getMonetizationInventory:async()=>state&&clone(state),saveMonetizationInventory:async s=>{state=clone(s);}};
 const youtube={uploadsPage:async()=>({ids:[]}),videoMetadata:async()=>[],
 completedBroadcastPage:async cursor=>{calls.push(cursor);if(cursor==='p2'&&fail)throw Error('temporary page failure');return {items:[],nextPageToken:cursor===null?'p2':cursor==='p2'?'p3':cursor==='p3'?'p4':null};},
 getBroadcastMonetization:async()=>null,enableArchivedBroadcastAds:async()=>{writes++;}};
 const make=()=>createChannelMonetizationInventory({store,youtube,callApi:f=>f(),now:()=>t});
 await make().step(channel);assert.equal(state.archiveScan.cursor,'p2');assert.equal(state.archiveScan.pages,1);
 fail=false;t+=300000;await make().step(channel);
 assert.deepEqual(calls,[null,'p2','p2','p3','p4']);assert.equal(state.archiveScan.pages,4);assert.equal(state.archiveScan.cursor,null);
 assert.ok(state.archiveScan.lastComplete);assert.equal(writes,0);
 t+=300000;await make().step(channel);assert.equal(calls.length,5);
 t+=12*60*60000;await make().step(channel);assert.equal(calls.length,8);assert.equal(state.archiveScan.cursor,'p4');
});

test('direct unknown broadcast lookup enables a verified eligible archive before chronological scan reaches it',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w',channel={id:target,uploads:'UU-test'},id='aaaaaaaaaaa',missing='bbbbbbbbbbb',foreign='ccccccccccc';
 let state=null,t=1800000000000,writes=0,reads=0,calls=0,enabled=false;
 const clone=x=>JSON.parse(JSON.stringify(x));
 const row={id,etag:'v',snippet:{channelId:target},status:{privacyStatus:'public',lifeCycleStatus:'complete'},monetizationDetails:{eligibleForAdsMonetization:true,adsMonetizationStatus:'off'}};
 const store={getMonetizationInventory:async()=>state&&clone(state),saveMonetizationInventory:async s=>{state=clone(s);}};
 const youtube={uploadsPage:async()=>({ids:[id,missing,foreign]}),videoMetadata:async ids=>ids.map(id=>({id,snippet:{channelId:target},status:{privacyStatus:'public'}})),
 completedBroadcastPage:async()=>({items:[]}),getBroadcastMonetizationBatch:async ids=>{calls++;assert.deepEqual(ids,[id,missing,foreign]);return [row,{...row,id:foreign,snippet:{channelId:'other'}},{...row,id:'zzzzzzzzzzz'}];},
 getBroadcastMonetization:async()=>{reads++;return {...row,monetizationDetails:{...row.monetizationDetails,adsMonetizationStatus:enabled?'on':'off'}};},
 enableArchivedBroadcastAds:async b=>{assert.equal(b.id,id);writes++;enabled=true;}};
 const w=createChannelMonetizationInventory({store,youtube,callApi:f=>f(),now:()=>t});
 await w.step(channel);const s=await w.status();
 assert.equal(s.archiveScan.directProbed,3);assert.equal(s.archiveScan.directMatches,1);
 assert.equal(s.archiveScan.verifiedEnabled,1);assert.equal(s.newlyMonetized,1);assert.equal(s.unverified,2);
 assert.equal(writes,1);assert.equal(reads,2);assert.equal(state.videos.zzzzzzzzzzz,undefined);
 t+=300000;await w.step(channel);assert.equal(calls,1);assert.equal(writes,1);
});

test('optional direct lookup failure does not block discovered eligible archive',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w',id='aaaaaaaaaaa',unknown='bbbbbbbbbbb',t=1800000000000;
 const row={id,etag:'v',snippet:{channelId:target},status:{privacyStatus:'public',lifeCycleStatus:'complete'},monetizationDetails:{eligibleForAdsMonetization:true,adsMonetizationStatus:'off'}};
 let state=null,enabled=false;
 const w=createChannelMonetizationInventory({store:{getMonetizationInventory:async()=>state,saveMonetizationInventory:async s=>{state=s;}},now:()=>t,callApi:f=>f(),youtube:{
 uploadsPage:async()=>({ids:[id,unknown]}),videoMetadata:async ids=>ids.map(id=>({id,snippet:{channelId:target},status:{privacyStatus:'public'}})),completedBroadcastPage:async()=>({items:[row]}),
 getBroadcastMonetizationBatch:async()=>{throw Error('unsupported');},
 getBroadcastMonetization:async()=>({...row,monetizationDetails:{...row.monetizationDetails,adsMonetizationStatus:enabled?'on':'off'}}),
 enableArchivedBroadcastAds:async()=>{enabled=true;}
 }});
 await w.step({id:target,uploads:'UU-test'});const s=await w.status();assert.equal(s.archiveScan.verifiedEnabled,1);assert.equal(s.archiveScan.directError,'direct_lookup_failed');assert.equal(s.unverified,1);
});

test('known eligible archive activation survives local discovery failures, but respects global pauses',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w',id='aaaaaaaaaaa',t=1800000000000;
 const row={id,etag:'v',snippet:{channelId:target},status:{privacyStatus:'public',lifeCycleStatus:'complete'},monetizationDetails:{eligibleForAdsMonetization:true,adsMonetizationStatus:'off'}};
 for(const mode of ['archive_failure','upload_failure','both_failure','archive_auth','upload_auth','archive_quota','upload_quota','direct_auth']){
  let state={version:1,channelId:target,mode:'full',cursor:null,cycle:1,tokens:[],videos:{[id]:{privacy:'public',archived:true,monetization:'off',checkedAt:t-1000},bbbbbbbbbbb:{privacy:'public'}},nextAt:0,failures:0},writes=0;
  const clone=x=>JSON.parse(JSON.stringify(x));
  const fail=stage=>{
   if(mode===stage+'_auth')throw Object.assign(Error('invalid_grant'),{status:401});
   if(mode===stage+'_quota')throw Object.assign(Error('quota'),{youtubeDataApiQuotaBlock:{blockedUntil:t+3600000}});
   if(mode===stage+'_failure'||mode==='both_failure')throw Object.assign(Error('temporary'),{status:503});
  };
  const w=createChannelMonetizationInventory({store:{getMonetizationInventory:async()=>clone(state),saveMonetizationInventory:async s=>{state=clone(s);}},now:()=>t,callApi:f=>f(),youtube:{
   uploadsPage:async()=>{fail('upload');return {ids:[id,'bbbbbbbbbbb']};},videoMetadata:async()=>[row,{id:'bbbbbbbbbbb',snippet:{channelId:target},status:{privacyStatus:'public'}}],
   completedBroadcastPage:async()=>{fail('archive');return {items:[row]};},getBroadcastMonetizationBatch:async()=>{if(mode==='direct_auth')fail('direct');return [];},
   getBroadcastMonetization:async()=>({...row,monetizationDetails:{...row.monetizationDetails,adsMonetizationStatus:writes?'on':'off'}}),enableArchivedBroadcastAds:async()=>{writes++;}
  }});
  const blocked=mode.endsWith('_auth')||mode.endsWith('_quota');
  if(blocked)await assert.rejects(()=>w.step({id:target,uploads:'UU-test'}),/invalid_grant|quota/);
  else await w.step({id:target,uploads:'UU-test'});
  assert.equal(writes,blocked?0:1,mode);
  assert.equal((await w.status()).newlyMonetized,blocked?0:1,mode);
  if(mode==='archive_failure'||mode==='both_failure')assert.equal(state.archiveScan.scanError,'archive_page_failed');
 }
});

test('authoritative video type routes archive probes first without treating unmatched records as ineligible',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w',t=1800000000000,channel={id:target,uploads:'UU-test'};
 const regular='aaaaaaaaaaa',archived='bbbbbbbbbbb',unknown='ccccccccccc';
 let state=null,probed=[],writes=0;
 const metadata=[
 {id:regular,snippet:{channelId:target,liveBroadcastContent:'none'},status:{privacyStatus:'public'}},
 {id:archived,snippet:{channelId:target,liveBroadcastContent:'none'},status:{privacyStatus:'public'},liveStreamingDetails:{actualEndTime:'2026-01-01T00:00:00Z'}},
 {id:unknown,snippet:{channelId:target},status:{privacyStatus:'public'}}];
 const w=createChannelMonetizationInventory({store:{getMonetizationInventory:async()=>state,saveMonetizationInventory:async s=>{state=s;}},now:()=>t,callApi:f=>f(),youtube:{
 uploadsPage:async()=>({ids:[regular,archived,unknown]}),videoMetadata:async()=>{throw Error('unexpected legacy metadata');},
 monetizationVideoMetadata:async ids=>metadata.filter(x=>ids.includes(x.id)),completedBroadcastPage:async()=>({items:[]}),
 getBroadcastMonetizationBatch:async ids=>{probed=ids;return [];},getBroadcastMonetization:async()=>null,enableArchivedBroadcastAds:async()=>{writes++;}
 }});
 await w.step(channel);const s=await w.status();
 assert.deepEqual(probed,[archived,unknown]);
 assert.equal(state.videos[regular].directProbeAt,undefined);
 assert.equal(state.videos[regular].monetization??null,null);
 assert.deepEqual(s.unverifiedContentTypes,{broadcast:1,nonbroadcast:1,unknown:1,unmatchedBroadcast:1});
 assert.equal(s.unverified,3);assert.equal(s.restricted,0);assert.equal(writes,0);
});

test('regular video compatibility probe is read-only, one-shot and never infers ad eligibility',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w',id='aaaaaaaaaaa',channel={id:target,uploads:'UU-test'};
 for(const mode of ['rejected','denied','absent','present','foreign','quota','authorization']){
  let t=1800000000000,state=null,calls=0,writes=0;
  const clone=x=>JSON.parse(JSON.stringify(x));
  const store={getMonetizationInventory:async()=>state&&clone(state),saveMonetizationInventory:async s=>{state=clone(s);}};
  const meta={id,snippet:{channelId:target,liveBroadcastContent:'none'},status:{privacyStatus:'public'}};
  const make=()=>createChannelMonetizationInventory({store,now:()=>t,callApi:f=>f(),youtube:{
    uploadsPage:async()=>({ids:[id]}),videoMetadata:async()=>[meta],completedBroadcastPage:async()=>({items:[]}),
    getBroadcastMonetization:async()=>null,enableArchivedBroadcastAds:async()=>{writes++;},
    probeRegularVideoMonetization:async received=>{
      assert.equal(received,id);calls++;
      if(mode==='rejected'||mode==='denied')throw {response:{status:mode==='rejected'?400:403,data:{error:{errors:[{reason:mode==='rejected'?'unknownPart':'forbidden'}]}}}};
      if(mode==='quota')throw Object.assign(Error('quota'),{youtubeDataApiQuotaBlock:{blockedUntil:t+3600000}});
      if(mode==='authorization')throw Object.assign(Error('invalid_grant'),{status:401});
      return {httpStatus:200,items:[{...meta,snippet:{channelId:mode==='foreign'?'other':target},...(mode==='present'?{monetizationDetails:{access:{allowed:true}}}:{})}]};
    }
  }});
  const blocked=['quota','authorization'].includes(mode);
  if(blocked)await assert.rejects(()=>make().step(channel),/quota|invalid_grant/);else await make().step(channel);
  const s=await make().status();
  assert.equal(s.regularCapabilityProbe.state,({rejected:'request_rejected',denied:'access_denied',absent:'field_absent',present:'field_returned',foreign:'no_verified_record',quota:'authorization_or_quota_blocked',authorization:'authorization_or_quota_blocked'})[mode]);
  assert.equal(s.regularCapabilityProbe.readOnly,true);assert.equal(s.unverified,1);assert.equal(s.monetized,0);assert.equal(s.restricted,0);assert.equal(writes,0);
  t+=3600001;await make().step(channel);assert.equal(calls,1);
 }
});

test('GTA title audit separates existing monetization from new verified activations',async()=>{
 const t=1800000000000,target='UC8C-RJ78JgAYHcNzptz2r7w';
 const state={version:1,channelId:target,mode:'idle',videos:{
 aaaaaaaaaaa:{title:'GTA 6 livestream',privacy:'public',archived:true,monetization:'on',checkedAt:t},
 bbbbbbbbbbb:{title:'Grand Theft Auto VI clip',privacy:'public',contentKind:'nonbroadcast'},
 ccccccccccc:{title:'GTA VI archive',privacy:'public',archived:true,monetization:'on',checkedAt:t,enabledAt:t},
 ddddddddddd:{title:'GTA 6 private',privacy:'private'},
 eeeeeeeeeee:{title:'GTA 60 unrelated',privacy:'public',monetization:'on',checkedAt:t},
 fffffffffff:{title:'GTA 6 expired',privacy:'public',monetization:'on',checkedAt:t-86400001,enabledAt:t-86400001},
 ggggggggggg:{title:'GTA 6 restricted',privacy:'public',monetization:'ineligible',checkedAt:t}
 }};
 const w=createChannelMonetizationInventory({store:{getMonetizationInventory:async()=>state},youtube:{},callApi:f=>f(),now:()=>t});
 assert.deepEqual((await w.status()).gtaTitleAudit,{titleMatches:6,public:5,nonpublic:1,visibilityUnknown:0,verifiedOn:2,verifiedOff:0,restricted:1,unverified:2,archived:2,nonbroadcast:1,unknownType:2,newlyActivated:1});
});

test('fresh regular classifications do not consume archive probe capacity, but stale or unknown evidence remains eligible for discovery',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w',t=1800000000000,day=86400000,channel={id:target,uploads:'UU-test'};
 const regular=Array.from({length:50},(_,i)=>String(i).padStart(11,'0'));
 const old='aaaaaaaaaaa',unknown='bbbbbbbbbbb',archive='ccccccccccc';
 const videos=Object.fromEntries(regular.map(id=>[id,{privacy:'public',contentKind:'nonbroadcast',classifyAt:t}]));
 videos[old]={privacy:'public',contentKind:'nonbroadcast',classifyAt:t-day-1};
 videos[unknown]={privacy:'public'};
 videos[archive]={privacy:'public',archived:true};
 let state={version:1,channelId:target,mode:'idle',cursor:null,cycle:1,tokens:[],videos,lastComplete:new Date(t).toISOString(),nextAt:t+day,archiveScan:{nextAt:0,lastComplete:new Date(t).toISOString(),pages:0,checked:0,attempts:0,verifiedEnabled:0,errors:0}},probed=[],writes=0;
 const w=createChannelMonetizationInventory({store:{getMonetizationInventory:async()=>state,saveMonetizationInventory:async s=>{state=s;}},now:()=>t,callApi:f=>f(),youtube:{
 completedBroadcastPage:async()=>({items:[]}),getBroadcastMonetizationBatch:async ids=>{probed=ids;return [];},getBroadcastMonetization:async()=>null,enableArchivedBroadcastAds:async()=>{writes++;}
 }});
 await w.step(channel);assert.deepEqual(probed,[archive,unknown,old]);
 assert.equal((await w.status()).unverified,53);assert.equal((await w.status()).monetized,0);assert.equal(writes,0);
});


test('Studio action group filtering preserves eligibility and paginates only matching public rows',async()=>{
 const t=Date.parse('2026-12-15T12:00:00Z');
 const state={version:1,channelId:'UC8C-RJ78JgAYHcNzptz2r7w',mode:'idle',lastComplete:new Date(t).toISOString(),videos:{
  aaaaaaaaaaa:{privacy:'public',contentKind:'nonbroadcast',monetization:'off',checkedAt:t},
  bbbbbbbbbbb:{privacy:'public',contentKind:'nonbroadcast'},
  ccccccccccc:{privacy:'public',contentKind:'broadcast'},
  ddddddddddd:{privacy:'public',contentKind:'nonbroadcast',monetization:'on',checkedAt:t},
  eeeeeeeeeee:{privacy:'private',contentKind:'nonbroadcast'},
  fffffffffff:{privacy:'public'}
 }};
 const w=createChannelMonetizationInventory({store:{getMonetizationInventory:async()=>state},youtube:{},callApi:()=>{throw Error('unexpected external call');},now:()=>t});
 const regular=await w.studioQueue({group:'nonbroadcast',limit:1});
 assert.equal(regular.total,2);assert.equal(regular.allPending,4);assert.equal(regular.nextOffset,1);
 assert.equal(regular.items[0].state,'verified_eligible_off');
 const next=await w.studioQueue({group:'nonbroadcast',offset:1,limit:1});
 assert.equal(next.items[0].state,'verification_required');assert.equal(next.nextOffset,null);
 assert.equal((await w.studioQueue({group:'verified_off'})).total,1);
 assert.equal((await w.studioQueue({group:'broadcast'})).total,1);
 assert.equal((await w.studioQueue({group:'unknown'})).total,1);
 await assert.rejects(w.studioQueue({group:'unsupported'}),/Invalid Studio queue group/);
 assert.equal(regular.automaticStudioWrites,false);
});
