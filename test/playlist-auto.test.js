const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPlaylistAutoAssigner, youtubeQuotaDate } = require('../src/playlist-auto');

test('automatic assignment reserves a daily slot and adds only confident matches', async () => {
  const reservations = [];
  const additions = [];
  const assigner = createPlaylistAutoAssigner({
    env: { YOUTUBE_AUTO_PLAYLIST_DAILY_LIMIT: '3' },
    now: () => Date.parse('2026-10-03T12:00:00Z'),
    store: { reservePlaylistAutoSlot: async (...args) => { reservations.push(args); return { allowed: true }; } },
    youtube: {
      listOwnedPlaylists: async () => [
        { id: 'PL1', title: 'ARC Raiders', description: '', privacyStatus: 'private' }
      ],
      addVideoToPlaylist: async (args) => { additions.push(args); return { alreadyAdded: false }; }
    },
    logger: { warn() {} }
  });
  const result = await assigner.assign({
    id: 'abcdefghijk', title: 'ARC Raiders clutch extraction',
    tags: ['gaming'], privacyStatus: 'private'
  });
  assert.equal(result.state, 'added');
  assert.equal(result.playlistId, 'PL1');
  assert.equal(additions[0].videoId, 'abcdefghijk');
  assert.deepEqual(reservations[0], ['private', 3, '2026-10-03']);
});

test('daily cap defers matched assignment without playlist writes', async () => {
  let listed = false;
  const assigner = createPlaylistAutoAssigner({
    store: { reservePlaylistAutoSlot: async () => ({ allowed: false }) },
    youtube: {
      listOwnedPlaylists: async () => {
        listed = true;
        return [{ id: 'PL1', title: 'ARC Raiders', description: '', privacyStatus: 'public' }];
      },
      addVideoToPlaylist: async () => ({ alreadyAdded: false })
    }
  });
  assert.equal((await assigner.assign({
    id: 'abcdefghijk', privacyStatus: 'public', title: 'ARC Raiders'
  })).state, 'daily_limit');
  assert.equal(listed, true);
});


test('catalog backlog classifies private and unlisted videos into private playlists only', async () => {
  const reservations = [];
  const additions = [];
  const results = [];
  const candidates = [
    { videoId: 'abcdefghijk', source: { title: 'ARC Raiders clutch extraction',
      description: '', tags: ['ARC Raiders'], privacyStatus: 'private' } },
    { videoId: 'lmnopqrstuv', source: { title: 'Naraka Bladepoint Songbird Arena',
      description: '', tags: ['Naraka Bladepoint'], privacyStatus: 'unlisted' } }
  ];
  const assigner = createPlaylistAutoAssigner({
    store: {
      listSeoNeedsPlaylist: async (_limit, group) => group === 'nonpublic' ? candidates : [],
      markSeoPlaylistResult: async (id, result) => results.push([id, result]),
      reservePlaylistAutoSlot: async (privacyStatus) => {
        reservations.push(privacyStatus);
        return { allowed: true };
      }
    },
    youtube: {
      listOwnedPlaylists: async () => [
        { id: 'PL-arc-private', title: 'ARC Raiders', privacyStatus: 'private' },
        { id: 'PL-arc-public', title: 'ARC Raiders', privacyStatus: 'public' },
        { id: 'PL-naraka-private', title: 'Naraka Bladepoint', privacyStatus: 'private' },
        { id: 'PL-naraka-public', title: 'Naraka Bladepoint', privacyStatus: 'public' }
      ],
      addVideoToPlaylist: async (input) => { additions.push(input); return { alreadyAdded: false }; }
    },
    logger: { warn() {} }
  });
  const result = await assigner.assignCatalogBacklog();
  assert.deepEqual(reservations, ['private', 'private']);
  assert.equal(result.attempted, 2);
  assert.equal(result.assigned, 2);
  assert.deepEqual(additions, [
    { playlistId: 'PL-arc-private', videoId: 'abcdefghijk' },
    { playlistId: 'PL-naraka-private', videoId: 'lmnopqrstuv' }
  ]);
  assert.ok(results.every(([, value]) => value.privacyStatus === 'private'));
});

test('playlist quota day follows YouTube midnight Pacific reset', () => {
  assert.equal(youtubeQuotaDate(Date.parse('2026-10-03T06:30:00Z')), '2026-10-02');
  assert.equal(youtubeQuotaDate(Date.parse('2026-10-03T08:00:00Z')), '2026-10-03');
});

test('ambiguous and unmatched videos remain unassigned for owner review', async () => {
  let reservations = 0;
  let additions = 0;
  let playlistCreates = 0;
  const assigner = createPlaylistAutoAssigner({
    store: {
      reservePlaylistAutoSlot: async () => { reservations += 1; return { allowed: true }; }
    },
    youtube: {
      listOwnedPlaylists: async () => [
        { id: 'PL-arc', title: 'ARC Raiders Highlights', privacyStatus: 'private' },
        { id: 'PL-shorts', title: 'ARC Raiders Shorts', privacyStatus: 'private' }
      ],
      createPlaylist: async () => { playlistCreates += 1; },
      addVideoToPlaylist: async () => { additions += 1; return { alreadyAdded: false }; }
    },
    logger: { warn() {} }
  });

  const unmatched = await assigner.assign({
    id: 'abcdefghijk', title: 'Unrecognized variety gameplay', tags: [], privacyStatus: 'private'
  });
  const ambiguous = await assigner.assign({
    id: 'lmnopqrstuv', title: 'ARC Raiders', tags: ['Highlights', 'Shorts'], privacyStatus: 'private'
  });

  assert.equal(unmatched.state, 'no_match');
  assert.equal(unmatched.needsReview, true);
  assert.equal(ambiguous.state, 'ambiguous');
  assert.equal(ambiguous.needsReview, true);
  assert.equal(reservations, 0);
  assert.equal(additions, 0);
  assert.equal(playlistCreates, 0);
});

test('playlist coverage audit compares every channel upload with all owned playlists', async () => {
  const requeued = [];
  const store = {
    getSeoSyncState: async () => ({ channelId: 'channel-1', completed: true, viewPriorityScanVersion: 1, }),
    requeueSeoPlaylistResults: async (ids) => { requeued.push(...ids); return ids.length; }
  };
  const youtube = {
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner', uploads: 'uploads-1' }),
    uploadsPage: async (_uploads, cursor) => cursor
      ? { ids: ['mmmmmmmmmmm'], nextPageToken: null }
      : { ids: ['aaaaaaaaaaa', 'bbbbbbbbbbb'], nextPageToken: 'older' },
    listOwnedPlaylists: async () => [
      { id: 'PL1', title: 'Arc Raiders', privacyStatus: 'public' },
      { id: 'PL2', title: 'Needs Playlist Review', privacyStatus: 'private' }
    ],
    listPlaylistVideoIds: async (playlistId) => playlistId === 'PL1'
      ? ['aaaaaaaaaaa', 'bbbbbbbbbbb'] : ['bbbbbbbbbbb']
  };
  const assigner = createPlaylistAutoAssigner({ store, youtube, now: () => Date.parse('2026-10-04T12:00:00Z') });

  const report = await assigner.reconcilePlaylistCoverage();

  assert.equal(report.catalogCount, 3);
  assert.equal(report.catalogPages, 2);
  assert.equal(report.playlistCount, 2);
  assert.equal(report.coveredCount, 2);
  assert.equal(report.missingCount, 1);
  assert.deepEqual(report.missingVideoIds, ['mmmmmmmmmmm']);
  assert.equal(report.complete, true);
  assert.equal(report.catalogScanComplete, true);
  assert.equal(report.requeuedCount, 1);
  assert.deepEqual(requeued, ['mmmmmmmmmmm']);
});

test('playlist coverage audit does not queue repairs until the catalog scan is complete', async () => {
  let requeueCalls = 0;
  const store = {
    getSeoSyncState: async () => ({ channelId: 'channel-1', completed: false }),
    requeueSeoPlaylistResults: async () => { requeueCalls += 1; return 0; }
  };
  const youtube = {
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner', uploads: 'uploads-1' }),
    uploadsPage: async () => ({ ids: ['aaaaaaaaaaa'], nextPageToken: null }),
    listOwnedPlaylists: async () => [],
    listPlaylistVideoIds: async () => []
  };
  const assigner = createPlaylistAutoAssigner({ store, youtube });
  const report = await assigner.reconcilePlaylistCoverage();
  assert.equal(report.missingCount, 1);
  assert.equal(report.catalogScanComplete, false);
  assert.equal(report.requeuedCount, 0);
  assert.equal(requeueCalls, 0);
});


test('playlist repair uses a 30-per-privacy-bucket cap and a 50-item batch', async () => {
  let requestedBatchSize = null;
  const assigner = createPlaylistAutoAssigner({
    env: { YOUTUBE_AUTO_PLAYLIST_DAILY_LIMIT: '999' },
    store: {
      listSeoNeedsPlaylist: async (limit, group) => { requestedBatchSize ||= []; requestedBatchSize.push([limit, group]); return []; },
      markSeoPlaylistResult: async () => {}
    },
    youtube: { listOwnedPlaylists: async () => [] }
  });
  assert.equal(assigner.dailyLimit, 30);
  const result = await assigner.assignCatalogBacklog();
  assert.deepEqual(requestedBatchSize, [[25, 'public'], [25, 'nonpublic']]);
  assert.deepEqual(result, { attempted: 0, assigned: 0 });
});

test('a full public playlist quota does not block private playlist repairs', async () => {
  const reservations = [];
  const additions = [];
  const marked = [];
  const candidates = [
    { videoId: 'abcdefghijk', source: { title: 'ARC Raiders extraction',
      tags: ['ARC Raiders'], privacyStatus: 'public' } },
    { videoId: 'lmnopqrstuv', source: { title: 'ARC Raiders extraction',
      tags: ['ARC Raiders'], privacyStatus: 'private' } }
  ];
  const assigner = createPlaylistAutoAssigner({
    env: { YOUTUBE_AUTO_PLAYLIST_DAILY_LIMIT: '1' },
    store: {
      listSeoNeedsPlaylist: async (_limit, group) => group === 'public' ? [candidates[0]] : [candidates[1]],
      markSeoPlaylistResult: async (id, result) => marked.push([id, result]),
      reservePlaylistAutoSlot: async (bucket) => {
        reservations.push(bucket);
        return { allowed: bucket === 'private' };
      }
    },
    youtube: {
      listOwnedPlaylists: async () => [
        { id: 'PL_PUBLIC', title: 'ARC Raiders', privacyStatus: 'public' },
        { id: 'PL_PRIVATE', title: 'ARC Raiders', privacyStatus: 'private' }
      ],
      addVideoToPlaylist: async (input) => {
        additions.push(input);
        return { alreadyAdded: false };
      }
    }
  });
  const result = await assigner.assignCatalogBacklog();
  assert.deepEqual(reservations, ['public', 'private']);
  assert.equal(result.attempted, 1);
  assert.equal(result.assigned, 1);
  assert.deepEqual(additions, [{ playlistId: 'PL_PRIVATE', videoId: 'lmnopqrstuv' }]);
  assert.deepEqual(marked.map(([id]) => id), ['lmnopqrstuv']);
});

test('Grove target mode requeues existing managed game memberships and missing uploads for canonical reconciliation',async()=>{
 const channelId='UC8C-RJ78JgAYHcNzptz2r7w',a='aaaaaaaaaaa',b='bbbbbbbbbbb',c='ccccccccccc';
 const calls=[];
 const store={getSeoSyncState:async()=>({channelId,completed:true,playlistCoverageAudit:{gamePolicyVersion:3,organizationVersion:1}}),
  requeueSeoPlaylistResults:async(ids,channel)=>{calls.push({ids,channel});return ids.length;}};
 const youtube={ownedChannel:async()=>({id:channelId,uploads:'uploads'}),assertTargetChannel:async()=>{},
  uploadsPage:async()=>({ids:[a,b,c]}),listOwnedPlaylists:async()=>[
   {id:'game',title:'GTA 6',privacyStatus:'public',channelId},
   {id:'format',title:'GTA 6 Shorts',privacyStatus:'public',channelId},
   {id:'curated',title:'Best of 2026',privacyStatus:'public',channelId}],
  listPlaylistVideoIds:async(id)=>id==='game'?[a,b]:id==='format'?[a]:[b],
  videoMetadata:async()=>[],listPlaylistItemsForVideo:async()=>[],removeVerifiedPlaylistItem:async()=>{}};
 const worker=createPlaylistAutoAssigner({store,youtube});
 assert.equal(worker.singleGameMode,true);
 const report=await worker.reconcilePlaylistCoverage();
 assert.equal(report.gameDuplicateCount,1);assert.deepEqual(report.gameReviewVideoIds,[a]);
 assert.equal(report.gamePolicyVersion,3);assert.equal(report.requeuedCount,2);
 assert.deepEqual(calls,[{ids:[a,c],channel:channelId}]);
});
test('Grove persisted daily cap skips target provider scans before new game assignments',async()=>{
 let providerCalls=0;
 const store={playlistAutoBudget:async()=>({used:30})};
 const youtube={ownedChannel:async()=>{providerCalls++;},assertTargetChannel:async()=>{},videoMetadata:async()=>[],
  listPlaylistItemsForVideo:async()=>[],removeVerifiedPlaylistItem:async()=>{}};
 const worker=createPlaylistAutoAssigner({store,youtube});
 const r=await worker.assign({id:'abcdefghijk',privacyStatus:'public',title:'GTA 6 livestream'});
 assert.equal(r.state,'daily_limit');assert.equal(providerCalls,0);
});

test('Grove migration recovers previously unmatched known-game candidates on complete audit',async()=>{
 const channelId='UC8C-RJ78JgAYHcNzptz2r7w',a='aaaaaaaaaaa',b='bbbbbbbbbbb';
 const calls=[];
 const store={getSeoSyncState:async()=>({channelId,completed:true,playlistCoverageAudit:{gamePolicyVersion:1}}),
  requeueSeoPlaylistResults:async()=>0,
  requeueRecognizedGamePlaylistResults:async(ids,channel,version)=>{calls.push({ids,channel,version});return 1;}};
 const youtube={ownedChannel:async()=>({id:channelId,uploads:'uploads'}),assertTargetChannel:async()=>{},
  uploadsPage:async()=>({ids:[a,b]}),listOwnedPlaylists:async()=>[{id:'ja',title:'グランド・セフト・オートVI',privacyStatus:'public',channelId}],
  listPlaylistVideoIds:async()=>[a],videoMetadata:async()=>[],listPlaylistItemsForVideo:async()=>[],removeVerifiedPlaylistItem:async()=>{}};
 const report=await createPlaylistAutoAssigner({store,youtube}).reconcilePlaylistCoverage();
 assert.equal(report.gamePolicyVersion,3);
 assert.equal(report.requeuedCount,1);
 assert.deepEqual(calls,[{ids:[a,b],channel:channelId,version:3}]);
});

test('known-game queue bypasses generic unmatched jobs and records quota holds without marking them completed',async()=>{
 const channelId='UC8C-RJ78JgAYHcNzptz2r7w',id='aaaaaaaaaaa';
 const selected=[],logs=[],marks=[];
 const store={listSeoNeedsPlaylist:async()=>{throw Error('legacy queue should not be used');},
  listRecognizedGamePlaylistCandidates:async(limit,group,channel)=>{selected.push({limit,group,channel});return group==='public'?[{videoId:id,source:{title:'GTA 6',privacyStatus:'public',channelId}}]:[];},
  markSeoPlaylistResult:async(...args)=>marks.push(args),playlistAutoBudget:async()=>({used:30})};
 const youtube={ownedChannel:async()=>{throw Error('held budget must prevent provider calls');},assertTargetChannel:async()=>{},videoMetadata:async()=>[],listPlaylistItemsForVideo:async()=>[],removeVerifiedPlaylistItem:async()=>{}};
 const worker=createPlaylistAutoAssigner({store,youtube,logger:{info:x=>logs.push(JSON.parse(x)),warn(){}}});
 const r=await worker.assignCatalogBacklog();
 assert.deepEqual(r,{attempted:0,assigned:0});
 assert.deepEqual(selected,[{limit:2,group:'public',channel:channelId},{limit:2,group:'nonpublic',channel:channelId}]);
 assert.equal(marks.length,0);
 assert.deepEqual(logs[0].outcomes,{daily_limit:1});
});

test('Grove uses existing playlists only and holds missing canonical destinations',async()=>{
 const channelId='UC8C-RJ78JgAYHcNzptz2r7w',id='abcdefghijk';
 let creates=0,writes=0;
 const worker=createPlaylistAutoAssigner({store:{},youtube:{
  ownedChannel:async()=>({id:channelId}),assertTargetChannel:async()=>{},
  videoMetadata:async()=>[{id,snippet:{channelId,title:'GTA 6 gameplay'},status:{privacyStatus:'public'}}],
  listOwnedPlaylists:async()=>[{id:'existing',title:'GTA 6 Shorts',channelId,privacyStatus:'public'}],
  createPlaylist:async()=>{creates++;},addVideoToPlaylist:async()=>{writes++;},
  listPlaylistItemsForVideo:async()=>[],removeVerifiedPlaylistItem:async()=>{writes++;}
 }});
 const result=await worker.assign({id,privacyStatus:'public'});
 assert.equal(result.state,'no_match');assert.equal(creates,0);assert.equal(writes,0);
});
test('Grove audits repeated items inside a single existing game playlist',async()=>{
 const channelId='UC8C-RJ78JgAYHcNzptz2r7w',a='aaaaaaaaaaa',b='bbbbbbbbbbb';
 let priority=null;
 const store={getSeoSyncState:async()=>({channelId,completed:true,playlistCoverageAudit:{gamePolicyVersion:3,organizationVersion:1}}),
  requeueSeoPlaylistResults:async(ids,channel,priorities)=>{priority={ids,channel,priorities};return ids.length;}};
 const youtube={ownedChannel:async()=>({id:channelId,uploads:'uploads'}),assertTargetChannel:async()=>{},
  uploadsPage:async()=>({ids:[a,b]}),listOwnedPlaylists:async()=>[{id:'game',title:'GTA 6',privacyStatus:'public',channelId}],
  listPlaylistVideoIds:async(id,options)=>{assert.equal(options.preserveDuplicates,true);return [a,a];},
  videoMetadata:async()=>[],listPlaylistItemsForVideo:async()=>[],removeVerifiedPlaylistItem:async()=>{}};
 const report=await createPlaylistAutoAssigner({store,youtube}).reconcilePlaylistCoverage();
 assert.equal(report.gameDuplicateCount,1);assert.equal(report.coveredCount,1);
 assert.deepEqual(priority,{ids:[a,b],channel:channelId,priorities:[a]});
});

test('Grove retires only empty duplicate containers from complete channel inventory',async()=>{
 const channelId='UC8C-RJ78JgAYHcNzptz2r7w',a='aaaaaaaaaaa';
 const retired=[];
 const store={getSeoSyncState:async()=>({channelId,completed:true,playlistCoverageAudit:{gamePolicyVersion:3,organizationVersion:1}}),
 reservePlaylistAutoSlot:async()=>({allowed:true})};
 const playlists=[{id:'PLgame',title:'GTA 6',privacyStatus:'public',channelId},
 {id:'PLduplicate',title:'GTA VI',privacyStatus:'public',channelId},
 {id:'PLformat',title:'GTA 6 Shorts',privacyStatus:'public',channelId},
 {id:'PLfive',title:'GTA 5',privacyStatus:'public',channelId}];
 const youtube={ownedChannel:async()=>({id:channelId,uploads:'uploads'}),assertTargetChannel:async()=>{},
 uploadsPage:async()=>({ids:[a]}),listOwnedPlaylists:async()=>playlists,
 listPlaylistVideoIds:async id=>id==='PLgame'||id==='PLformat'?[a]:[],
 videoMetadata:async()=>[],listPlaylistItemsForVideo:async()=>[],removeVerifiedPlaylistItem:async()=>{},
 retireEmptyGamePlaylist:async p=>{retired.push(p.playlistId);return {state:'retired'};}};
 const report=await createPlaylistAutoAssigner({store,youtube,logger:{info(){},warn(){}}}).reconcilePlaylistCoverage();
 assert.equal(report.duplicatePlaylistCount,2);assert.equal(report.retiredPlaylistCount,1);
 assert.deepEqual(retired,['PLduplicate']);
});
