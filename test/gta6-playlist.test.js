'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isGta6Title, isGeneralGta6Playlist, createGta6PlaylistWorker } = require('../src/gta6-playlist');

async function exerciseGta6(assert,make,match,general){
  assert.equal(match('GTA6 PS5'),true);assert.equal(match('Grand Theft Auto VI trailer'),true);assert.equal(match('GTA-VI'),true);
  for(const title of ['GTA 5','GTA Online','GTA VII','GTA 60','NotGTA6'])assert.equal(match(title),false);
  assert.equal(general('Grand Theft Auto VI'),true);assert.equal(general('GTA 6 Shorts'),false);
  const target='UC8C-RJ78JgAYHcNzptz2r7w',a='aaaaaaaaaaa',b='bbbbbbbbbbb',c='ccccccccccc',d='ddddddddddd';
  let lists=[{id:'old',title:'GTA 5',channelId:target,privacyStatus:'public'},{id:'hidden',title:'GTA 6',channelId:target,privacyStatus:'private'}],members=new Set(),creates=0,adds=0,slots=0;
  const store={async listPublicGta6Candidates(){return[a,b,c,d,a];},async reservePlaylistAutoSlot(){slots++;return{allowed:true};},async markSeoPlaylistResult(id,result){assert.equal(id,a);assert.equal(result.route,'gta6_exact_title');}};
  const youtube={async ownedChannel(){return{id:target};},async listOwnedPlaylists(){return lists;},async listPlaylistVideoIds(){return [...members];},async videoMetadata(){return[{id:a,snippet:{channelId:target,title:'GTA VI gameplay'},status:{privacyStatus:'public'}},{id:b,snippet:{channelId:target,title:'GTA 6 private'},status:{privacyStatus:'private'}},{id:c,snippet:{channelId:'another',title:'GTA 6'},status:{privacyStatus:'public'}},{id:d,snippet:{channelId:target,title:'GTA 5'},status:{privacyStatus:'public'}}];},async createPlaylist(p){creates++;const created={...p,id:'new',channelId:target};lists.push(created);return created;},async addVideoToPlaylist({playlistId,videoId}){assert.equal(playlistId,'new');assert.equal(videoId,a);adds++;members.add(videoId);return{alreadyAdded:false};}};
  const worker=make({store,youtube,callApi:f=>f(),quotaDate:()=> '2026-12-11',nextQuotaReset:()=>Infinity});
  let r=await worker.run();assert.equal(r.newlyAdded,1);assert.equal(r.covered,1);assert.equal(creates,1);assert.equal(adds,1);assert.equal(slots,2);
  r=await worker.run();assert.equal(r.newlyAdded,0);assert.equal(creates,1);assert.equal(adds,1);
  const wrong=make({store,youtube:{...youtube,ownedChannel:async()=>({id:'wrong'})},callApi:f=>f(),quotaDate:()=>'',nextQuotaReset:()=>Infinity});
  await assert.rejects(()=>wrong.run(),/mismatch/);assert.equal(adds,1);
}

test('GTA 6 exact aliases, owned public playlist, fresh privacy checks and idempotence',()=>exerciseGta6(assert,createGta6PlaylistWorker,isGta6Title,isGeneralGta6Playlist));

test('generic playlist routing keeps GTA V and GTA VI separate', () => {
  const { chooseAutoPlaylist } = require('../src/youtube-playlists');
  const playlists = [{ id: 'gta6', title: 'GTA 6', privacyStatus: 'public' },
    { id: 'gta5', title: 'GTA 5', privacyStatus: 'public' }];
  const result = chooseAutoPlaylist({ title: 'GTA 5 gameplay', tags: ['GTA 6'], privacyStatus: 'public' }, playlists);
  assert.notEqual(result.playlist?.id, 'gta6');
  assert.equal(chooseAutoPlaylist({ title: 'GTA 6 gameplay', privacyStatus: 'public' }, playlists).playlist?.id, 'gta6');
});

test('Grove lifecycle: partial assignment, persisted quota after restart, next-day recovery, verified membership',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w',ids=['aaaaaaaaaaa','bbbbbbbbbbb','ccccccccccc'];
 const members=new Set(),receipts=new Set();
 let day=0,used=0,reads=0,writes=0;
 const clock=()=>day*86400000;
 const store={async playlistAutoBudget(){return {used};},async listPublicGta6Candidates(){return ids;},
  async reservePlaylistAutoSlot(){if(used>=2)return {allowed:false};used++;return {allowed:true};},
  async markSeoPlaylistResult(id){assert.ok(members.has(id));receipts.add(id);}};
 const youtube={async ownedChannel(){return {id:target};},async listOwnedPlaylists(){return [{id:'gta6',title:'GTA 6',channelId:target,privacyStatus:'public'}];},
  async listPlaylistVideoIds(){return [...members];},async videoMetadata(batch){return batch.map(id=>({id,snippet:{channelId:target,title:'GTA 6 gameplay'},status:{privacyStatus:'public'}}));},
  async addVideoToPlaylist({videoId}){assert.ok(!members.has(videoId));members.add(videoId);writes++;return {alreadyAdded:false};}};
 const make=()=>createGta6PlaylistWorker({store,youtube,now:clock,dailyLimit:2,quotaDate:()=>String(day),nextQuotaReset:()=>clock()+86400000,callApi:async f=>{reads++;return f();}});
 const a=await make().run();
 assert.equal(a.newlyAdded,2);assert.equal(a.remaining,1);assert.equal(a.dailyLimit,true);
 const before=reads;const restarted=make();
 const held=await restarted.run();assert.equal(held.reason,'persisted_daily_limit');assert.equal(reads,before);
 day++;used=0;
 const b=await restarted.run();assert.equal(b.newlyAdded,1);assert.equal(b.remaining,0);
 assert.equal(writes,3);assert.equal(receipts.size,3);
 const c=await restarted.run();assert.equal(c.newlyAdded,0);assert.equal(writes,3);
});
