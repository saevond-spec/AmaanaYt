'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {gameForTitle,gamePlaylist,reconcileGameVideo}=require('../src/game-playlist-policy');
const target='UC8C-RJ78JgAYHcNzptz2r7w',videoId='abcdefghijk';
const p=(id,title,privacyStatus='public',channelId=target)=>({id,title,privacyStatus,channelId});
function fixture(title='GTA VI livestream',privacy='public'){
 const playlists=[p('canonical','GTA 6'),p('shorts','GTA VI Shorts'),p('wrong','GTA 5'),p('curated','Best of 2026'),p('private','GTA 6','private')];
 const rows=new Map(playlists.map(x=>[x.id,[]]));
 const entry=(id,playlistId)=>({id,playlistId,videoId});
 for(const id of ['shorts','wrong','curated'])rows.get(id).push(entry('item-'+id,id));
 let budget=1,writes=0,adds=0,removes=0,omit=false;
 const youtube={
  async videoMetadata(){return [{id:videoId,snippet:{title,channelId:target},status:{privacyStatus:privacy}}];},
  async listPlaylistItemsForVideo(id){return rows.get(id).map(x=>({...x}));},
  async addVideoToPlaylist({playlistId}){writes++;adds++;if(!omit)rows.get(playlistId).push(entry('new',playlistId));},
  async removeVerifiedPlaylistItem({playlistId,itemId}){assert.ok(rows.get(privacy==='public'?'canonical':'private').length);writes++;removes++;rows.set(playlistId,rows.get(playlistId).filter(x=>x.id!==itemId));}
 };
 return {playlists,rows,youtube,entry,setBudget:n=>budget=n,omit:()=>omit=true,counts:()=>({writes,adds,removes}),
  run:()=>reconcileGameVideo({videoId,playlists,channelId:target,youtube,callApi:f=>f(),reserve:async()=>budget-->0})};
}
test('Grove identifies game rather than format and refuses ambiguous game comparisons',()=>{
 assert.equal(gameForTitle('GTA VI livestream'),'GTA 6');
 assert.equal(gameForTitle('GTA 5 vs GTA 6'),null);
 assert.equal(gameForTitle('Apex Legends gameplay'),'Apex Legends');
 assert.deepEqual(gamePlaylist('GTA VI Shorts'),{game:'GTA 6',general:false});
 assert.equal(gamePlaylist('Best of 2026'),null);
});
test('single-game lifecycle preserves existing entries at cap, resumes cleanup, and verifies idempotence',async()=>{
 const f=fixture();
 const first=await f.run();
 assert.equal(first.state,'daily_limit');
 assert.equal(f.rows.get('canonical').length,1);
 assert.equal(f.rows.get('shorts').length,1);
 f.setBudget(3);
 const second=await f.run();
 assert.equal(second.gameMembershipVerified,true);assert.equal(second.removed,2);
 assert.equal(f.rows.get('canonical').length,1);assert.equal(f.rows.get('shorts').length,0);assert.equal(f.rows.get('wrong').length,0);
 assert.equal(f.rows.get('curated').length,1);
 assert.equal((await f.run()).removed,0);assert.deepEqual(f.counts(),{writes:3,adds:1,removes:2});
});
test('no removal when destination write is not verified',async()=>{
 const f=fixture();f.omit();f.setBudget(4);
 const r=await f.run();assert.equal(r.state,'retry');assert.equal(r.reason,'destination_membership_unverified');
 assert.equal(f.counts().removes,0);assert.equal(f.rows.get('shorts').length,1);
});
test('private videos stay in private canonical game playlist',async()=>{
 const f=fixture('GTA 6 gameplay','private');f.setBudget(4);
 const r=await f.run();assert.equal(r.playlistId,'private');assert.equal(r.gameMembershipVerified,true);
 assert.equal(f.rows.get('canonical').length,0);assert.equal(f.rows.get('private').length,1);
});
test('duplicate entries within canonical playlist are removed without removing the final entry',async()=>{
 const f=fixture();f.setBudget(5);f.rows.get('canonical').push(f.entry('keep','canonical'),f.entry('extra','canonical'));
 const r=await f.run();assert.equal(r.gameMembershipVerified,true);assert.equal(r.removed,3);
 assert.deepEqual(f.rows.get('canonical').map(e=>e.id),['keep']);
});
test('ambiguous titles and missing canonical playlists cause no mutations',async()=>{
 const f=fixture('GTA 5 vs GTA 6');assert.equal((await f.run()).state,'no_match');assert.equal(f.counts().writes,0);
 const g=fixture('GTA VI livestream');g.playlists.splice(0,1);
 assert.equal((await g.run()).state,'no_match');assert.equal(g.counts().writes,0);
});
test('unreadable membership aborts before writing',async()=>{
 const f=fixture();f.youtube.listPlaylistItemsForVideo=async()=>{throw Error('read failed');};
 await assert.rejects(f.run(),/read failed/);assert.equal(f.counts().writes,0);
});

test('Japanese and English game aliases share one canonical identity, not a second playlist',async()=>{
 const {titles}=require('../src/game-title-localizations');
 for(const [en,ja] of Object.entries(titles)){
  assert.equal(gameForTitle(ja),en);
  assert.deepEqual(gamePlaylist(ja),{game:en,general:true});
 }
 assert.equal(gameForTitle('グランド・セフト・オートVI ライブ配信'),'GTA 6');
 assert.equal(gameForTitle('グランド・セフト・オートV ライブ配信'),'GTA 5');
 assert.equal(gameForTitle('GTA 6 グランド・セフト・オートVI'),'GTA 6');
 assert.equal(gameForTitle('GTA 5 グランド・セフト・オートVI'),null);
 const f=fixture('グランド・セフト・オートVI ライブ配信');
 f.playlists.find(x=>x.id==='canonical').title='グランド・セフト・オートVI';
 f.setBudget(4);
 const result=await f.run();
 assert.equal(result.playlistId,'canonical');assert.equal(result.gameMembershipVerified,true);
 assert.equal(f.rows.get('canonical').length,1);assert.equal(f.rows.get('shorts').length,0);
});

test('Grove creates a missing canonical destination once, verifies it, and resumes without duplicates',async()=>{
 const owned=[p('format','GTA VI Shorts')],members=new Map([['format',[{id:'old',playlistId:'format',videoId}]]]);
 let budget=1,creates=0,adds=0,removes=0;
 const youtube={
  async videoMetadata(){return [{id:videoId,snippet:{title:'GTA VI livestream',channelId:target},status:{privacyStatus:'public'}}];},
  async listOwnedPlaylists(){return owned.map(x=>({...x}));},
  async createPlaylist(input){assert.equal(input.title,'GTA 6');assert.equal(input.privacyStatus,'public');creates++;owned.push(p('new',input.title,input.privacyStatus));members.set('new',[]);return {id:'new'};},
  async listPlaylistItemsForVideo(id){return members.get(id).map(x=>({...x}));},
  async addVideoToPlaylist({playlistId}){adds++;members.get(playlistId).push({id:'keep',playlistId,videoId});},
  async removeVerifiedPlaylistItem({playlistId,itemId}){assert.equal(members.get('new').length,1);removes++;members.set(playlistId,members.get(playlistId).filter(x=>x.id!==itemId));}
 };
 const run=()=>reconcileGameVideo({videoId,playlists:[p('format','GTA VI Shorts')],channelId:target,youtube,callApi:f=>f(),reserve:async()=>budget-->0,allowCreate:true});
 const first=await run();assert.equal(first.state,'daily_limit');assert.equal(creates,1);assert.equal(adds,0);assert.equal(removes,0);
 budget=2;
 const second=await run();assert.equal(second.gameMembershipVerified,true);assert.equal(second.playlistId,'new');
 assert.equal(creates,1);assert.equal(adds,1);assert.equal(removes,1);
 assert.equal((await run()).removed,0);assert.equal(creates,1);assert.equal(adds,1);
});
test('missing destination recovery refuses incomplete inventory and unconfirmed creation',async()=>{
 const f=fixture();f.playlists.splice(0,1);
 let creates=0;
 f.youtube.listOwnedPlaylists=async()=>[p('foreign','GTA 6','public','other')];
 f.youtube.createPlaylist=async()=>{creates++;return {id:'not-confirmed'};};
 const run=()=>reconcileGameVideo({videoId,playlists:f.playlists,channelId:target,youtube:f.youtube,callApi:f=>f(),reserve:async()=>true,allowCreate:true});
 await assert.rejects(run(),/inventory incomplete/);assert.equal(creates,0);
 f.youtube.listOwnedPlaylists=async()=>f.playlists.map(x=>({...x}));
 const result=await run();assert.equal(result.state,'retry');assert.equal(result.reason,'canonical_creation_unverified');assert.equal(creates,1);
 assert.equal(f.counts().writes,0);
});

test('Grove keeps GTA editions and Apex separate regardless of upload format',()=>{
 const {duplicateGamePlaylists,selectGamePlaylist}=require('../src/game-playlist-policy');
 const playlists=[p('six','GTA 6'),p('five','GTA 5'),p('online','GTA Online'),p('apex','Apex Legends'),
 p('six-ja','グランド・セフト・オートVI'),p('apex-live','Apex Legends Live'),p('private-six','GTA 6','private'),
 p('curated','Best of Apex Legends'),p('foreign','GTA 6','public','foreign')];
 for(const [title,id] of [['GTA VI livestream','six'],['GTA V Shorts','five'],['GTA Online gameplay','online'],['Apex Legends Live','apex'],['エーペックスレジェンズ ライブ配信','apex']]){
  assert.equal(selectGamePlaylist({snippet:{title},status:{privacyStatus:'public'}},playlists,target).canonical.id,id);
 }
 assert.deepEqual(duplicateGamePlaylists(playlists,target).map(x=>x.playlistId),['six-ja','apex-live']);
 assert.deepEqual(gamePlaylist('GTA 6 | グランド・セフト・オートVI'),{game:'GTA 6',general:true});
 assert.deepEqual(gamePlaylist('エーペックスレジェンズ ライブ配信'),{game:'Apex Legends',general:false});
 assert.equal(gamePlaylist('GTA 6 | GTA Online'),null);
 assert.equal(gameForTitle('GTA V vs GTA Online'),null);
});
