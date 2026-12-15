const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizePlaylistInput, canAddVideoToPlaylist, createYouTubePlaylistClient } = require('../src/youtube-playlists');
const youtube = require('../src/youtube');

test('playlist creation defaults to private and validates privacy and input limits', () => {
  assert.deepEqual(normalizePlaylistInput({ title: '  ARC Raiders  ' }),
    { title: 'ARC Raiders', description: '', privacyStatus: 'private' });
  assert.throws(() => normalizePlaylistInput({ title: ' ' }), /1–150 characters/);
  assert.throws(() => normalizePlaylistInput({ title: 'Gameplay', privacyStatus: 'listed' }), /privacy/);
  assert.throws(() => normalizePlaylistInput({ title: 'Gameplay', description: 'x'.repeat(5001) }), /5,000/);
});

test('non-public videos can only be added to private playlists', () => {
  assert.equal(canAddVideoToPlaylist('public', 'public'), true);
  assert.equal(canAddVideoToPlaylist('public', 'private'), true);
  assert.equal(canAddVideoToPlaylist('unlisted', 'private'), true);
  assert.equal(canAddVideoToPlaylist('private', 'public'), false);
  assert.equal(canAddVideoToPlaylist('private', 'unlisted'), false);
  assert.equal(canAddVideoToPlaylist('unknown', 'private'), false);
});

test('owned playlist listing paginates and returns only display-safe fields', async () => {
  const calls = [];
  const client = createYouTubePlaylistClient(async () => ({ playlists: { list: async (args) => {
    calls.push(args);
    return calls.length === 1
      ? { data: { nextPageToken: 'page-2', items: [{ id: 'PL1', snippet: { title: 'Highlights' }, status: { privacyStatus: 'private' } }] } }
      : { data: { items: [{ id: 'PL2', snippet: { title: 'Public' }, status: { privacyStatus: 'public' } }] } };
  } } }));
  const playlists = await client.listOwnedPlaylists();
  assert.deepEqual(playlists.map((item) => item.id), ['PL1', 'PL2']);
  assert.deepEqual(calls.map((call) => call.mine), [true, true]);
  assert.equal(calls[1].pageToken, 'page-2');
  assert.equal(calls[0].maxResults, 50);
  assert.deepEqual(calls[0].part, ['snippet', 'status', 'localizations']);
});

test('video playlist insertion is idempotent and uses the YouTube video resource type', async () => {
  const inserted = [];
  let exists = true;
  const client = createYouTubePlaylistClient(async () => ({
    playlistItems: {
      list: async () => ({ data: { items: exists ? [{ id: 'item-1', snippet: { resourceId: { videoId: 'abcdefghijk' } } }] : [] } }),
      insert: async (args) => { inserted.push(args); return { data: { id: 'item-2' } }; }
    }
  }));
  assert.deepEqual(await client.addVideoToPlaylist({ playlistId: 'PL1', videoId: 'abcdefghijk' }),
    { alreadyAdded: true, itemId: 'item-1' });
  assert.equal(inserted.length, 0);
  exists = false;
  assert.deepEqual(await client.addVideoToPlaylist({ playlistId: 'PL1', videoId: 'abcdefghijk' }),
    { alreadyAdded: false, itemId: 'item-2' });
  assert.equal(inserted[0].requestBody.snippet.resourceId.kind, 'youtube#video');
  assert.equal(inserted[0].requestBody.snippet.playlistId, 'PL1');
  await assert.rejects(client.addVideoToPlaylist({ playlistId: 'PL1', videoId: 'bad' }), /11-character/);
});


test('Japanese playlist localization preserves other languages and uses the playlist ETag', async () => {
  const existing = {
    id: 'PL-ARC', etag: '"playlist-etag"',
    snippet: { title: 'Apex Legends Highlights',
      description: 'English description https://example.com/playlist',
      channelId: 'channel-1', defaultLanguage: 'en' },
    localizations: {
      es: { title: 'Destacados de Apex', description: 'Lista en español' },
      ja: { title: '古いプレイリスト', description: '古い説明です。' }
    }
  };
  let updateRequest;
  const client = createYouTubePlaylistClient(async () => ({
    playlists: {
      list: async () => ({ data: { items: [existing] } }),
      update: async (params, options) => { updateRequest = { params, options }; return { data: {} }; }
    },
    channels: { list: async () => ({ data: { items: [{
      id: 'channel-1', snippet: { defaultLanguage: 'en' },
      brandingSettings: { channel: { defaultLanguage: 'en' } }
    }] } }) }
  }));
  await assert.rejects(client.updateJapanesePlaylistLocalization({ id: 'PL-ARC', etag: 'stale' }, {
    title: 'Apex Legendsのハイライト',
    description: 'Apexの名場面 https://example.com/playlist'
  }), (error) => error.status === 409);
  assert.equal(updateRequest, undefined);
  await client.updateJapanesePlaylistLocalization({ id: 'PL-ARC', etag: '"playlist-etag"' }, {
    title: 'Apex Legendsのハイライト',
    description: 'Apexの名場面 https://example.com/playlist'
  });
  assert.deepEqual(updateRequest.params.part, ['snippet', 'localizations']);
  assert.deepEqual(updateRequest.params.requestBody.snippet, {
    title: existing.snippet.title, description: existing.snippet.description, defaultLanguage: 'en'
  });
  assert.deepEqual(updateRequest.params.requestBody.localizations.es, existing.localizations.es);
  assert.deepEqual(updateRequest.params.requestBody.localizations.ja, {
    title: 'Apex Legendsのハイライト',
    description: 'Apexの名場面 https://example.com/playlist'
  });
  assert.equal(updateRequest.params.requestBody.status, undefined);
  assert.equal(updateRequest.options.headers['If-Match'], '"playlist-etag"');
});

test('automatic playlist matching uses specific metadata and respects video privacy', () => {
  const { chooseAutoPlaylist } = require('../src/youtube-playlists');
  const playlists = [
    { id: 'PL-ARC', title: 'ARC Raiders Highlights', description: '', privacyStatus: 'private' },
    { id: 'PL-APEX', title: 'Apex Legends', description: '', privacyStatus: 'private' },
    { id: 'PL-GENERIC', title: 'Gaming Highlights', description: '', privacyStatus: 'private' },
    { id: 'PL-PUBLIC', title: 'ARC Raiders', description: '', privacyStatus: 'public' }
  ];
  const match = chooseAutoPlaylist({
    id: 'abcdefghijk', privacyStatus: 'private',
    title: 'ARC Raiders Highlights: Clutch Extraction', tags: ['gaming', 'Highlights'],
    description: 'A highlight from this ARC Raiders match.'
  }, playlists);
  assert.equal(match.state, 'matched');
  assert.equal(match.playlist.id, 'PL-ARC');

  const ambiguous = chooseAutoPlaylist({
    id: 'abcdefghijk', privacyStatus: 'private', title: 'ARC Raiders',
    tags: ['gaming', 'Highlights', 'Shorts']
  }, [
    playlists[0],
    { id: 'PL-ARC-SHORTS', title: 'ARC Raiders Shorts', description: '', privacyStatus: 'private' }
  ]);
  assert.equal(ambiguous.state, 'ambiguous');

  const publicMatch = chooseAutoPlaylist({
    id: 'abcdefghijk', privacyStatus: 'public', title: 'ARC Raiders clutch',
    tags: ['ARC Raiders']
  }, playlists);
  assert.equal(publicMatch.state, 'matched');
  assert.equal(publicMatch.playlist.id, 'PL-PUBLIC');

  const generic = chooseAutoPlaylist({
    id: 'abcdefghijk', privacyStatus: 'private', title: 'Gaming highlights compilation'
  }, playlists);
  assert.equal(generic.state, 'no_match');

  const privateNoLeak = chooseAutoPlaylist({
    id: 'abcdefghijk', privacyStatus: 'private', title: 'ARC Raiders gameplay'
  }, [playlists[3]]);
  assert.equal(privateNoLeak.state, 'no_match');
});

test('playlist video listing paginates and deduplicates playlist memberships', async () => {
  const calls = [];
  const client = createYouTubePlaylistClient(async () => ({ playlistItems: { list: async (args) => {
    calls.push(args);
    return calls.length === 1
      ? { data: { nextPageToken: 'page-2', items: [
        { snippet: { resourceId: { videoId: 'abcdefghijk' } } },
        { snippet: { resourceId: { videoId: 'lmnopqrstuv' } } }
      ] } }
      : { data: { items: [
        { snippet: { resourceId: { videoId: 'abcdefghijk' } } },
        { snippet: { resourceId: { videoId: 'zyxwvutsrqp' } } }
      ] } };
  } } }));
  assert.deepEqual(await client.listPlaylistVideoIds('PL1'),
    ['abcdefghijk', 'lmnopqrstuv', 'zyxwvutsrqp']);
  assert.deepEqual(calls.map((call) => call.pageToken || null), [null, 'page-2']);
  assert.ok(calls.every((call) => call.maxResults === 50));
});

test('YouTube module exposes playlist membership listing for full coverage audits', () => {
  assert.equal(typeof youtube.listPlaylistVideoIds, 'function');
});

test('playlist membership cleanup verifies owner, game scope and exact item identity before delete',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w',videoId='abcdefghijk';
 let actualVideo=videoId,actualTitle='GTA 6',deletes=0;
 const client=createYouTubePlaylistClient(async()=>({
  channels:{list:async()=>({data:{items:[{id:target}]}})},
  playlists:{list:async()=>({data:{items:[{id:'PL1',snippet:{channelId:target,title:actualTitle}}]}})},
  playlistItems:{
   list:async()=>({data:{items:[{id:'item1',snippet:{playlistId:'PL1',resourceId:{videoId:actualVideo}}}]}}),
   delete:async args=>{assert.deepEqual(args,{id:'item1'});deletes++;}
  }
 }));
 assert.deepEqual(await client.listPlaylistItemsForVideo('PL1',videoId),[{id:'item1',playlistId:'PL1',videoId}]);
 actualVideo='bbbbbbbbbbb';
 await assert.rejects(client.removeVerifiedPlaylistItem({playlistId:'PL1',videoId,itemId:'item1'}),/changed before removal/);
 actualVideo=videoId;actualTitle='Best of 2026';
 await assert.rejects(client.removeVerifiedPlaylistItem({playlistId:'PL1',videoId,itemId:'item1'}),/game scope mismatch/);
 assert.equal(deletes,0);
 actualTitle='GTA 6';
 assert.deepEqual(await client.removeVerifiedPlaylistItem({playlistId:'PL1',videoId,itemId:'item1'}),{removed:true});
 assert.equal(deletes,1);
});


test('Grove corroborates an empty filtered destination via full pagination',async()=>{
 const calls=[],videoId='abcdefghijk',playlistId='PL1';
 const row=(id,v)=>({id,snippet:{playlistId,resourceId:{videoId:v}}});
 const client=createYouTubePlaylistClient(async()=>({playlistItems:{list:async args=>{
  calls.push(args);
  if(args.videoId)return {data:{items:[]}};
  if(!args.pageToken)return {data:{nextPageToken:'p2',items:[row('unrelated','lmnopqrstuv')]}};
  return {data:{items:[row('actual',videoId),row('duplicate',videoId)]}};
 }}}));
 assert.deepEqual(await client.listPlaylistItemsForVideo(playlistId,videoId,{verifyEmpty:true}),[
  {id:'actual',playlistId,videoId},{id:'duplicate',playlistId,videoId}
 ]);
 assert.equal(calls.length,3);
 assert.equal(calls[1].videoId,undefined);
 assert.equal(calls[2].pageToken,'p2');
});
test('Grove rejects ambiguous destination inventory rather than trusting absence',async()=>{
 const client=createYouTubePlaylistClient(async()=>({playlistItems:{list:async args=>args.videoId
  ?{data:{items:[]}}:{data:{items:[{id:'bad',snippet:{playlistId:'foreign',resourceId:{videoId:'abcdefghijk'}}}]}}
 }}));
 await assert.rejects(client.listPlaylistItemsForVideo('PL1','abcdefghijk',{verifyEmpty:true}),/inventory identity mismatch/);
});

test('inventory audit can retain duplicate video occurrences without changing ordinary reads',async()=>{
 const videoId='abcdefghijk';
 const client=createYouTubePlaylistClient(async()=>({playlistItems:{list:async()=>({data:{items:[
 {snippet:{resourceId:{videoId}}},{snippet:{resourceId:{videoId}}}
 ]}})}}));
 assert.deepEqual(await client.listPlaylistVideoIds('PL1'),[videoId]);
 assert.deepEqual(await client.listPlaylistVideoIds('PL1',{preserveDuplicates:true}),[videoId,videoId]);
});

test('empty duplicate retirement verifies owner, exact game, visibility, emptiness and retained destination',async()=>{
 const channelId='UC8C-RJ78JgAYHcNzptz2r7w';
 const rows=[{id:'PLkeep',etag:'etag1',snippet:{channelId,title:'GTA 6',description:''},status:{privacyStatus:'public'},contentDetails:{itemCount:1}},
 {id:'PLduplicate',etag:'etag2',snippet:{channelId,title:'GTA VI',description:''},status:{privacyStatus:'public'},contentDetails:{itemCount:0}}];
 let deletes=0,items=[],total=0;
 const client=createYouTubePlaylistClient(async()=>({channels:{list:async()=>({data:{items:[{id:channelId}]}})},
 playlists:{list:async()=>({data:{items:rows}}),delete:async(args,options)=>{assert.equal(args.id,'PLduplicate');assert.equal(options.headers['If-Match'],'etag2');deletes++;rows.splice(1,1);}},
 playlistItems:{list:async()=>({data:{items,pageInfo:{totalResults:total}}})}}));
 const args={playlistId:'PLduplicate',canonicalId:'PLkeep',channelId};
 rows[1].snippet.title='GTA 5';
 assert.equal((await client.retireEmptyGamePlaylist(args)).state,'held');
 rows[1].snippet.title='GTA VI';rows[1].status.privacyStatus='private';
 assert.equal((await client.retireEmptyGamePlaylist(args)).state,'held');
 rows[1].status.privacyStatus='public';rows[1].contentDetails.itemCount=1;
 assert.equal((await client.retireEmptyGamePlaylist(args)).state,'held');
 rows[1].contentDetails.itemCount=0;items=[{id:'item'}];total=1;
 assert.equal((await client.retireEmptyGamePlaylist(args)).state,'held');
 items=[];total=0;rows[1].snippet.description='unique notes';
 assert.equal((await client.retireEmptyGamePlaylist(args)).state,'held');
 rows[1].snippet.description='';
 assert.equal(deletes,0);
 assert.equal((await client.retireEmptyGamePlaylist(args)).state,'retired');
 assert.equal(deletes,1);assert.equal(rows[0].id,'PLkeep');
});
