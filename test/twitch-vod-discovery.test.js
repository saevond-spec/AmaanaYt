'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createTwitchVodDiscovery}=require('../src/twitch-vod-discovery');
test('Twitch VOD discovery is read-only, bounded, deduplicated and measures genuine view velocity',async()=>{
 let t=1800000000000,state=null,calls=0,views=20;
 const item={id:'123',user_id:'7',type:'archive',viewable:'public',title:'  GTA 6   stream ',description:' Original text  ',language:'en',created_at:new Date(t-48*3600000).toISOString(),view_count:views};
 const store={getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async s=>{state=s;}};
 const twitch={isConnected:async()=>true,listRecentArchivedVods:async options=>{calls++;assert.deepEqual(options,{first:100,maxPages:2,includeSnapshot:true});const row={...item,view_count:views};return {ownerId:'7',videos:[row,row,{...row,id:'124',viewable:'private'},{...row,id:'125',type:'highlight'},{...row,id:'126',view_count:-1}]};}};
 const w=createTwitchVodDiscovery({store,twitch,now:()=>t,logger:{}});
 await w.run();let s=await w.status();assert.equal(s.discovered,1);assert.equal(s.draftsReady,1);assert.equal(s.automaticWrites,false);
 assert.equal(s.items[0].recentViewsPerHour,null);assert.equal(s.items[0].viewsPerDay,10);
 assert.deepEqual(s.items[0].proposedChanges,{title:'GTA 6 stream',description:'Original text'});
 await w.run();assert.equal(calls,1);
 t+=3600000;views=24;await w.run();s=await w.status();assert.equal(s.items[0].recentViewsPerHour,4);assert.equal(s.measuredVelocity,1);
 assert.equal(s.items[0].metadataApplied,false);assert.equal(s.items[0].marketVerified,false);
});
test('Twitch VOD scan fails closed on account changes',async()=>{
 const t=1800000000000,state={ownerId:'7',nextAt:0};let saves=0;
 const w=createTwitchVodDiscovery({store:{getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async s=>{saves++;assert.equal(s.status,'owner_mismatch');}},twitch:{isConnected:async()=>true,listRecentArchivedVods:async()=>({ownerId:'8',videos:[]})},now:()=>t});
 await assert.rejects(()=>w.run(),/owner mismatch/);assert.equal(saves,1);
});

test('Twitch evidence links use only matching owned clips; no cross-owner links',async()=>{
 let state=null,t=1800000000000,clipCalls=0;
 const vod={id:'1',user_id:'7',type:'archive',viewable:'public',title:'Gameplay',description:'Existing',created_at:new Date(t-3600000).toISOString(),view_count:2};
 const w=createTwitchVodDiscovery({store:{getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async s=>{state=s;}},twitch:{isConnected:async()=>true,listRecentArchivedVods:async()=>({ownerId:'7',videos:[vod]}),listClipsForVod:async()=>{clipCalls++;return [{id:'OwnedClip',video_id:'1',broadcaster_id:'7',view_count:3},{id:'Foreign',video_id:'1',broadcaster_id:'9',view_count:99},{id:'WrongVod',video_id:'2',broadcaster_id:'7',view_count:99},{id:'../bad',video_id:'1',broadcaster_id:'7',view_count:99}];}},now:()=>t,logger:{}});
 await w.run();assert.equal(state.clipLinkedDrafts,1);assert.equal(state.items[0].proposedChanges.description,'Existing\nClips from this broadcast:\nhttps://clips.twitch.tv/OwnedClip');assert.equal(state.items[0].metadataApplied,false);
 t+=3600000;await w.run();assert.equal(clipCalls,1);
});
test('Twitch throttling persists backoff, hides stale results and recovers after restart',async()=>{
 let t=1800000000000,state={ownerId:'7',status:'scanned',sampleAt:t-3600000,items:[{id:'1'}],nextAt:0},calls=0,fail=true;
 const store={getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async s=>{state=s;}};
 const twitch={isConnected:async()=>true,listRecentArchivedVods:async()=>{calls++;if(fail)throw Object.assign(Error('rate limited'),{status:429});return {ownerId:'7',videos:[]};}};
 let w=createTwitchVodDiscovery({store,twitch,now:()=>t,logger:{}});
 await assert.rejects(()=>w.run(),/rate limited/);assert.equal(state.status,'rate_limited');assert.equal(state.items.length,1);assert.equal((await w.status()).items.length,0);
 w=createTwitchVodDiscovery({store,twitch,now:()=>t,logger:{}});await w.run();assert.equal(calls,1);
 t+=3600000;fail=false;await w.run();assert.equal(state.status,'scanned');assert.equal(state.discovered,0);
});

test('VOD state read failure cannot erase prior inventory',async()=>{
 let saves=0,reads=0;
 const w=createTwitchVodDiscovery({store:{getTwitchVodDiscoveryState:async()=>{throw Error('database read failed');},saveTwitchVodDiscoveryState:async()=>{saves++;}},twitch:{isConnected:async()=>{reads++;return true;}},logger:{}});
 await assert.rejects(()=>w.run(),/database read failed/);
 assert.equal(saves,0);assert.equal(reads,0);
});
test('ambiguous VOD snapshot commit is not overwritten by stale prior state',async()=>{
 let saves=0,state={ownerId:'7',nextAt:0,items:[]};
 const w=createTwitchVodDiscovery({store:{getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async next=>{saves++;state=next;throw Error('ambiguous commit');}},twitch:{isConnected:async()=>true,listRecentArchivedVods:async()=>({ownerId:'7',videos:[]})},logger:{}});
 await assert.rejects(()=>w.run(),/ambiguous commit/);
 assert.equal(saves,1);assert.equal(state.status,'scanned');
});

test('existing VOD exact saved metadata readback is distinct from automated writes',async()=>{
 let state=null,t=1800000000000;
 const vod={id:'1',user_id:'7',type:'archive',viewable:'public',title:'  My stream  ',description:'Existing',created_at:new Date(t-14*86400000).toISOString(),view_count:2};
 const store={getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async s=>{state=s;}};
 const w=createTwitchVodDiscovery({store,twitch:{isConnected:async()=>true,listRecentArchivedVods:async()=>({ownerId:'7',videos:[vod]})},now:()=>t,logger:{}});
 await w.run();assert.equal(state.observedMatchingEdits,0);assert.equal(state.items[0].proposedChanges.title,'My stream');
 vod.title='My stream';t+=3600000;await w.run();assert.equal(state.observedMatchingEdits,1);
 assert.equal(state.items[0].editReceipt.automatedWrite,false);assert.equal(state.items[0].metadataApplied,false);
 t+=3600000;await w.run();assert.equal(state.observedMatchingEdits,1);
 vod.title='Another title';t+=3600000;await w.run();assert.equal(state.observedMatchingEdits,0);
});
test('legacy recent-only clip evidence is refreshed for an older VOD',async()=>{
 let t=1800000000000,calls=0,state={ownerId:'7',nextAt:0,items:[{id:'1',clipEvidence:{checkedAt:t,clips:[]}}]};
 const vod={id:'1',user_id:'7',type:'archive',viewable:'public',title:'Gameplay',description:'',created_at:new Date(t-14*86400000).toISOString(),view_count:3};
 const w=createTwitchVodDiscovery({store:{getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async s=>{state=s;}},twitch:{isConnected:async()=>true,listRecentArchivedVods:async()=>({ownerId:'7',videos:[vod]}),listClipsForVod:async()=>{calls++;return [{id:'OlderClip',video_id:'1',broadcaster_id:'7',view_count:2}];}},now:()=>t,logger:{}});
 await w.run();assert.equal(calls,1);assert.equal(state.clipLinkedDrafts,1);assert.equal(state.items[0].clipEvidence.windowVersion,2);
 t+=3600000;await w.run();assert.equal(calls,1);
});

test('blank VOD descriptions use only specific source title and UTC archive date',async()=>{
 const t=Date.parse('2026-12-14T12:00:00Z');let state;
 const base={user_id:'7',type:'archive',viewable:'public',language:'en',created_at:'2026-12-13T20:00:00Z',view_count:3,description:''};
 const videos=[{...base,id:'1',title:'GTA VI exploration'},{...base,id:'2',title:'Gameplay'},{...base,id:'3',title:'GTA V and GTA VI'},{...base,id:'4',title:'Apex Legends',description:'Creator description'},{...base,id:'5',title:'Fortnite',language:'ja'},{...base,id:'6',title:'Fortnite #test'}];
 const worker=createTwitchVodDiscovery({store:{getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async s=>{state=s;}},twitch:{isConnected:async()=>true,listRecentArchivedVods:async()=>({ownerId:'7',videos})},now:()=>t,logger:{}});
 await worker.run();
 assert.equal(state.sourceTitleContextDrafts,1);
 const item=state.items.find(v=>v.id==='1');
 assert.equal(item.proposedChanges.description,'Twitch past broadcast: GTA VI exploration\nBroadcast date (UTC): 2026-12-13.');
 assert.equal(item.gameplayVerified,false);assert.equal(item.metadataApplied,false);assert.equal(state.automaticWrites,false);
 assert.equal(state.items.filter(v=>v.sourceTitleContextOnly).length,1);
});

test('VOD evidence prioritizes unresolved archives while reserving oldest-first capacity',async()=>{
 const t=Date.parse('2026-12-14T12:00:00Z'),reads=[];
 const base={user_id:'7',type:'archive',viewable:'public',language:'en',created_at:'2026-12-13T20:00:00Z',view_count:3,description:''};
 const videos=['1','2','3','4','5'].map(id=>({...base,id,title:Number(id)>=4?'Gameplay':'GTA VI exploration'}));
 let state={ownerId:'7',nextAt:0,items:videos.map(v=>({id:v.id,state:Number(v.id)>=4?'content_evidence_needed':'draft_ready'}))};
 const worker=createTwitchVodDiscovery({store:{getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async s=>{state=s;}},
 twitch:{isConnected:async()=>true,listRecentArchivedVods:async()=>({ownerId:'7',videos}),listClipsForVod:async v=>{reads.push(v.id);return[];}},now:()=>t,logger:{}});
 await worker.run();
 assert.deepEqual(reads,['1','4','5']);
 assert.equal(state.draftsReady,3);assert.equal(state.evidenceNeeded,2);
 assert.deepEqual(state.holdReasons,{game_identity_not_corroborated:2,no_matching_clips_returned:2});
 assert.equal(state.automaticWrites,false);
 assert.equal(state.items.find(v=>v.id==='4').metadataApplied,false);
});

test('25 archive completion simulation preserves restart state, bounded requests and exact readback',async()=>{
 let t=Date.parse('2026-12-15T03:00:00Z'),state=null,perCycle=0;
 const owner='7',videos=Array.from({length:25},(_,i)=>({id:String(100+i),user_id:owner,type:'archive',viewable:'public',language:'en',created_at:'2026-12-14T00:00:00Z',view_count:10,title:i<14?'GTA VI gameplay':'Gameplay',description:''}));
 const store={getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async s=>{state=JSON.parse(JSON.stringify(s));}};
 const twitch={isConnected:async()=>true,listRecentArchivedVods:async()=>({ownerId:owner,videos}),listClipsForVod:async v=>{
  perCycle++;return Number(v.id)>=114?[{id:'FixtureClip'+v.id,video_id:v.id,broadcaster_id:owner,view_count:3},{id:'ForeignClip',video_id:v.id,broadcaster_id:'8',view_count:99}]:[];
 }};
 const run=async()=>{perCycle=0;await createTwitchVodDiscovery({store,twitch,now:()=>t,logger:{}}).run();assert.ok(perCycle<=3);assert.equal(state.automaticWrites,false);};
 const progress=[];
 for(let i=0;i<7;i++){await run();progress.push(state.draftsReady);if(i<6)t+=3600000;}
 assert.deepEqual(progress,[14,16,18,20,22,24,25]);
 assert.equal(state.evidenceNeeded,0);assert.equal(state.observedMatchingEdits,0);
 for(const item of state.items){assert.equal(item.metadataApplied,false);assert.ok(!JSON.stringify(item.proposedChanges).includes('ForeignClip'));Object.assign(videos.find(v=>v.id===item.id),item.proposedChanges);}
 // Fixture-only external edit: no worker write capability is supplied.
 t+=3600000;await run();assert.equal(state.observedMatchingEdits,25);
 assert.ok(state.items.every(v=>v.editReceipt?.automatedWrite===false&&v.metadataApplied===false));
});

test('Atlas cached category requires exact owner, stream, VOD and bounded timestamp evidence',async()=>{
 const t=Date.parse('2026-12-14T12:00:00Z'),started='2026-12-13T20:00:00Z',seen='2026-12-13T21:00:00Z';
 const videos=Array.from({length:9},(_,i)=>({id:String(i+1),stream_id:String(100+i),user_id:'7',type:'archive',viewable:'public',title:'Gameplay',description:'',language:'en',created_at:started,duration:'2h',view_count:3}));
 const liveSessions=Object.fromEntries(videos.map(v=>[v.stream_id,{streamId:v.stream_id,vodId:v.id,streamUserId:'7',streamStartedAt:started,lastSeenAt:seen,gameName:'Apex Legends',streamTitle:'Gameplay'}]));
 liveSessions['101'].streamUserId='8';
 liveSessions['102'].vodId='999';
 liveSessions['103'].lastSeenAt='2026-12-14T01:00:00Z';
 liveSessions['104'].streamStartedAt='2026-12-13T19:00:00Z';
 liveSessions['105'].gameName='Just Chatting';
 liveSessions['106'].streamTitle='test stream';
 videos[7].description='Creator description';
 videos[8].title='Uncertain custom title';
 let state=null,clipCalls=0;
 const worker=createTwitchVodDiscovery({store:{getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async s=>{state=s;},getTwitchHighlightDiscoveryState:async()=>({liveSessions})},
 twitch:{isConnected:async()=>true,listRecentArchivedVods:async()=>({ownerId:'7',videos}),listClipsForVod:async()=>{clipCalls++;return[];}},now:()=>t,logger:{}});
 await worker.run();
 assert.equal(state.sessionCategoryContextDrafts,1);assert.equal(state.draftsReady,1);assert.equal(state.evidenceNeeded,8);
 const item=state.items.find(v=>v.id==='1');
 assert.equal(item.proposedChanges.description,'Twitch past broadcast.\nRecorded stream category: Apex Legends.\nBroadcast date (UTC): 2026-12-13.');
 assert.equal(item.metadataApplied,false);assert.equal(item.gameplayVerified,false);assert.equal(state.automaticWrites,false);assert.equal(clipCalls,3);
});

test('archive category receipt survives live session pruning with bounded owner-isolated retention',async()=>{
 const {retainArchiveCategoryEvidence}=require('../src/twitch-highlight-discovery');
 const t=Date.parse('2026-12-14T12:00:00Z'),started='2026-12-13T20:00:00Z',seen=Date.parse('2026-12-13T21:00:00Z');
 const v={id:'1',stream_id:'100',user_id:'7',type:'archive',viewable:'public',title:'Gameplay',description:'',language:'en',created_at:started,duration:'2h',view_count:3};
 const session={streamId:'100',vodId:'1',streamUserId:'7',streamStartedAt:started,gameName:'Apex Legends'};
 const stream={id:'100',user_id:'7',started_at:started,game_name:'Apex Legends',title:'Gameplay'};
 const saved={liveSessions:{'100':session},archiveCategoryEvidence:{'999':{streamUserId:'8',lastSeenAt:new Date(seen).toISOString()}}};
 assert.equal(retainArchiveCategoryEvidence(saved,session,{...stream,game_name:''},seen),false);
 assert.equal(retainArchiveCategoryEvidence(saved,session,{...stream,user_id:'8'},seen),false);
 assert.equal(retainArchiveCategoryEvidence(saved,session,stream,seen),true);
 assert.deepEqual(Object.keys(saved.archiveCategoryEvidence),['100']);
 delete saved.liveSessions['100'];
 let state=null;
 const worker=createTwitchVodDiscovery({store:{getTwitchVodDiscoveryState:async()=>state,saveTwitchVodDiscoveryState:async s=>{state=s;},getTwitchHighlightDiscoveryState:async()=>JSON.parse(JSON.stringify(saved))},
 twitch:{isConnected:async()=>true,listRecentArchivedVods:async()=>({ownerId:'7',videos:[v]})},now:()=>t,logger:{}});
 await worker.run();assert.equal(state.sessionCategoryContextDrafts,1);assert.equal(state.automaticWrites,false);
 const many={archiveCategoryEvidence:Object.fromEntries(Array.from({length:205},(_,i)=>[String(1000+i),{streamUserId:'7',lastSeenAt:new Date(seen-1000-i).toISOString()}]))};
 assert.equal(retainArchiveCategoryEvidence(many,session,stream,seen),true);
 assert.equal(Object.keys(many.archiveCategoryEvidence).length,200);assert.ok(many.archiveCategoryEvidence['100']);
});
