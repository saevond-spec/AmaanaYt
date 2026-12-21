'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createJapaneseLocalizationWorker } = require('../src/japanese-localization-worker');

const FIXED_NOW = Date.parse('2026-10-19T12:00:00.000Z');
const CHANNEL_ID = 'UCchannel123456';

function memoryStore(initial = {}) {
  let state = structuredClone(initial);
  return {
    async getJapaneseLocalizationAutopilotState() { return structuredClone(state); },
    async saveJapaneseLocalizationAutopilotState(next) { state = structuredClone(next); },
    read() { return structuredClone(state); }
  };
}

function japaneseResult(entry) {
  return {
    id: entry.id,
    title: ('日本語 ' + (entry.title || 'タイトル')).slice(0, entry.titleLimit || 100),
    description: '日本語の説明です。'
  };
}

function connectedYouTube({ channel, videos = [], playlists = [] } = {}) {
  const updates = [];
  const youtube = {
    async isConnected() { return true; },
    async channelSeo() { return structuredClone(channel); },
    async updateJapaneseChannelLocalization(expected, value) {
      updates.push({ kind: 'channel', expected, value });
    },
    async ownedVideosCursorPage(token) {
      return { channelId: CHANNEL_ID, items: structuredClone(token ? [] : videos), nextPageToken: null };
    },
    async updateJapaneseVideoLocalization(expected, value) {
      updates.push({ kind: 'video', expected, value });
    },
    async listOwnedPlaylists() { return structuredClone(playlists); },
    async updateJapanesePlaylistLocalization(expected, value) {
      updates.push({ kind: 'playlist', expected, value });
    }
  };
  return { youtube, updates };
}

const translate = async (entries) => entries.map(japaneseResult);

test('autopilot directly saves missing profile, video, and playlist translations and keeps existing Japanese entries', async () => {
  const store = memoryStore({ enabled: true });
  const { youtube, updates } = connectedYouTube({
    channel: { id: CHANNEL_ID, etag: 'channel-etag', title: 'Saevond', description: 'Gaming channel', localizations: {} },
    videos: [
      { id: 'aaaaaaaaaaa', etag: 'video-a', snippet: { channelId: CHANNEL_ID, title: 'Video A', description: 'Gameplay' }, localizations: {} },
      { id: 'bbbbbbbbbbb', etag: 'video-b', snippet: { channelId: CHANNEL_ID, title: 'Video B', description: 'Highlights' }, localizations: {} },
      { id: 'ccccccccccc', etag: 'video-c', snippet: { channelId: CHANNEL_ID, title: 'Video C', description: 'Already translated' }, localizations: { ja: { title: '既存', description: '既存の説明' } } }
    ],
    playlists: [
      { id: 'PL-one', etag: 'playlist-a', title: 'Gameplay', description: 'Recent matches', localizations: {} },
      { id: 'PL-two', etag: 'playlist-b', title: 'Existing', description: 'Keep this', localizations: { ja: { title: '保存済み', description: '変更しない' } } }
    ]
  });
  const worker = createJapaneseLocalizationWorker({
    store, youtube, env: { SEO_AI_API_KEY: 'configured', SEO_AI_MODEL: 'test-model' },
    translate, now: () => FIXED_NOW, logger: { error() {} }
  });

  const result = await worker.run();

  assert.equal(result.status, 'monitoring');
  assert.deepEqual(result.lastRun, { channel: 1, videos: 2, playlists: 1, conflicts: 0 });
  assert.equal(result.updatesToday, 4);
  assert.deepEqual(updates.map((update) => update.kind), ['channel', 'video', 'video', 'playlist']);
  assert.equal(updates[0].expected.etag, 'channel-etag');
  assert.equal(updates[0].value.title.startsWith('日本語'), true);
  assert.equal(store.read().enabled, true);
});

test('autopilot pauses at the daily update cap before calling YouTube or the translator', async () => {
  const store = memoryStore({ enabled: true, quotaDate: '2026-10-19', updatesToday: 100 });
  let youtubeCalls = 0;
  let translationCalls = 0;
  const youtube = { async channelSeo() { youtubeCalls += 1; } };
  const worker = createJapaneseLocalizationWorker({
    store, youtube, env: { SEO_AI_API_KEY: 'configured', SEO_AI_MODEL: 'test-model' },
    translate: async () => { translationCalls += 1; return []; },
    now: () => FIXED_NOW, logger: { error() {} }
  });

  const result = await worker.run();

  assert.equal(result.status, 'quota_wait');
  assert.equal(result.updatesToday, 100);
  assert.equal(youtubeCalls, 0);
  assert.equal(translationCalls, 0);
});

test('autopilot rechecks a partially processed video page on the next run and advances only after it is complete', async () => {
  const first = { id: 'aaaaaaaaaaa', etag: 'video-a', snippet: { channelId: CHANNEL_ID, title: 'Video A', description: '' }, localizations: {} };
  const second = { id: 'bbbbbbbbbbb', etag: 'video-b', snippet: { channelId: CHANNEL_ID, title: 'Video B', description: '' }, localizations: {} };
  const store = memoryStore({ enabled: true, quotaDate: '2026-10-19', updatesToday: 0 });
  const { youtube, updates } = connectedYouTube({
    channel: { id: CHANNEL_ID, etag: 'channel-etag', title: 'Saevond', description: 'Profile', localizations: { ja: { title: 'Saevond', description: 'プロフィール' } } },
    videos: [first, second]
  });
  youtube.ownedVideosCursorPage = async (token) => ({
    channelId: CHANNEL_ID,
    items: token ? [] : [structuredClone(first), structuredClone(second)],
    nextPageToken: token ? null : 'page-two'
  });
  youtube.updateJapaneseVideoLocalization = async (expected, value) => {
    updates.push({ kind: 'video', expected, value });
    if (expected.id === first.id) first.localizations.ja = value;
    if (expected.id === second.id) second.localizations.ja = value;
  };
  const worker = createJapaneseLocalizationWorker({
    store, youtube, env: { SEO_AI_API_KEY: 'configured', SEO_AI_MODEL: 'test-model' },
    translate, runUpdateLimit: 1, now: () => FIXED_NOW, logger: { error() {} }
  });

  const firstRun = await worker.run();
  assert.equal(firstRun.updatesToday, 1);
  assert.equal(firstRun.videoPageToken, null);
  assert.equal(updates.length, 1);

  const secondRun = await worker.run();
  assert.equal(secondRun.updatesToday, 2);
  assert.equal(secondRun.videoPageToken, 'page-two');
  assert.equal(updates.length, 2);
  assert.equal(updates[1].expected.id, second.id);
});

test('autopilot records provider failure and honors its retry backoff', async () => {
  const store = memoryStore({ enabled: true });
  let calls = 0;
  const { youtube } = connectedYouTube({
    channel: { id: CHANNEL_ID, etag: 'channel-etag', title: 'Saevond', description: 'Profile', localizations: {} }
  });
  const worker = createJapaneseLocalizationWorker({
    store, youtube, env: { SEO_AI_API_KEY: 'configured', SEO_AI_MODEL: 'test-model' },
    translate: async () => { calls += 1; throw new Error('provider unavailable'); },
    now: () => FIXED_NOW, logger: { error() {} }
  });

  const failed = await worker.run();
  const retried = await worker.run();

  assert.equal(failed.status, 'error');
  assert.equal(failed.lastError, 'provider unavailable');
  assert.equal(Date.parse(failed.retryAfter), FIXED_NOW + 60 * 60 * 1000);
  assert.equal(retried.status, 'error');
  assert.equal(calls, 1);
});

test('autopilot honors a provider 429 retry hint and grows fallback delays after repeated failures', async () => {
  let currentTime = FIXED_NOW;
  const store = memoryStore({ enabled: true });
  let calls = 0;
  const { youtube } = connectedYouTube({
    channel: { id: CHANNEL_ID, etag: 'channel-etag', title: 'Saevond', description: 'Profile', localizations: {} }
  });
  const worker = createJapaneseLocalizationWorker({
    store, youtube, env: { SEO_AI_API_KEY: 'configured', SEO_AI_MODEL: 'test-model' },
    translate: async () => {
      calls += 1;
      const error = new Error('provider quota limited');
      error.status = 429;
      error.retryAfterPresent = calls === 1;
      error.retryAfterMs = 30_000;
      throw error;
    },
    now: () => currentTime, logger: { error() {} }
  });

  const first = await worker.run();
  assert.equal(Date.parse(first.retryAfter), FIXED_NOW + 30_000);
  await worker.run();
  assert.equal(calls, 1);

  currentTime += 30_001;
  const second = await worker.run();
  assert.equal(Date.parse(second.retryAfter), currentTime + 2 * 60 * 60 * 1000);
  assert.equal(second.retryAttempts, 2);
  assert.equal(calls, 2);

  currentTime += 2 * 60 * 60 * 1000 + 1;
  const third = await worker.run();
  assert.equal(Date.parse(third.retryAfter), currentTime + 4 * 60 * 60 * 1000);
  assert.equal(third.retryAttempts, 3);
  assert.equal(calls, 3);
});

test('autopilot resets an expired YouTube page token and restarts the video scan', async () => {
  const store = memoryStore({
    enabled: true, videoPageToken: 'expired-page-token',
    quotaDate: '2026-10-19', updatesToday: 0
  });
  const { youtube } = connectedYouTube({
    channel: { id: CHANNEL_ID, etag: 'channel-etag', title: 'Saevond', description: 'Profile',
      localizations: { ja: { title: 'Saevond', description: 'プロフィール' } } }
  });
  const pageTokens = [];
  youtube.ownedVideosCursorPage = async (token) => {
    pageTokens.push(token);
    if (token) {
      const error = new Error('page token expired');
      error.status = 400;
      throw error;
    }
    return { channelId: CHANNEL_ID, items: [], nextPageToken: null };
  };
  const worker = createJapaneseLocalizationWorker({
    store, youtube, env: { SEO_AI_API_KEY: 'configured', SEO_AI_MODEL: 'test-model' },
    translate, now: () => FIXED_NOW, logger: { error() {} }
  });

  const result = await worker.run();

  assert.deepEqual(pageTokens, ['expired-page-token', null]);
  assert.equal(result.status, 'monitoring');
  assert.equal(result.videoPageToken, null);
});


test('readback distinguishes verified writes from mismatches and retains original English',async()=>{
 const store=memoryStore({enabled:true});
 const channel={id:CHANNEL_ID,etag:'etag',title:'Saevond',description:'Profile',localizations:{}};
 const {youtube}=connectedYouTube({channel});
 youtube.channelSeo=async()=>structuredClone(channel);
 youtube.updateJapaneseChannelLocalization=async(_expected,edit)=>{channel.localizations.ja=edit;};
 const worker=createJapaneseLocalizationWorker({store,youtube,env:{SEO_AI_API_KEY:'configured',SEO_AI_MODEL:'test-model'},translate,now:()=>FIXED_NOW,targetChannelId:CHANNEL_ID,verifySaved:true,logger:{error(){},info(){}}});
 const result=await worker.run();
 assert.equal(result.verifiedTotal,1);assert.equal(result.unverifiedTotal,0);
 assert.equal(channel.description,'Profile');
});
test('readback does not count provider acceptance as verified when Japanese localization is missing',async()=>{
 const store=memoryStore({enabled:true});
 const {youtube}=connectedYouTube({channel:{id:CHANNEL_ID,etag:'etag',title:'Saevond',description:'Profile',localizations:{}}});
 const worker=createJapaneseLocalizationWorker({store,youtube,env:{SEO_AI_API_KEY:'configured',SEO_AI_MODEL:'test-model'},translate,now:()=>FIXED_NOW,targetChannelId:CHANNEL_ID,verifySaved:true,logger:{error(){},info(){}}});
 const result=await worker.run();
 assert.equal(result.verifiedTotal,0);assert.equal(result.unverifiedTotal,1);
});

test('Gemini fallback is selected only on a scheduled retry after provider 503',async()=>{
 let currentTime=FIXED_NOW;
 const store=memoryStore({enabled:true});
 const {youtube,updates}=connectedYouTube({channel:{id:CHANNEL_ID,etag:'etag',title:'Saevond',description:'Profile',localizations:{}}});
 const models=[];
 const worker=createJapaneseLocalizationWorker({store,youtube,env:{SEO_AI_API_KEY:'test-only',SEO_AI_MODEL:'primary',SEO_AI_FALLBACK_MODEL:'fallback',SEO_AI_BASE_URL:'https://generativelanguage.googleapis.com/v1beta/openai/'},now:()=>currentTime,logger:{},translate:async(entries,options)=>{
  models.push(options.model);
  if(options.model==='primary')throw Object.assign(new Error('Japanese translation provider returned HTTP 503'),{status:503,retryAfterPresent:true,retryAfterMs:30000});
  return entries.map(japaneseResult);
 }});
 const first=await worker.run();
 assert.equal(first.status,'error');assert.deepEqual(models,['primary']);assert.equal(updates.length,0);
 await worker.run();assert.deepEqual(models,['primary']);
 currentTime+=30001;
 const recovered=await worker.run();
 assert.deepEqual(models,['primary','fallback']);assert.equal(updates.length,1);
 assert.equal(recovered.status,'monitoring');assert.equal(recovered.translationModel,'fallback');
});
test('model selection does not bypass quota, cross endpoints or accept stale arbitrary models',()=>{
 const {selectTranslationModel}=require('../src/japanese-localization-worker');
 const env={SEO_AI_MODEL:'primary',SEO_AI_FALLBACK_MODEL:'fallback',SEO_AI_BASE_URL:'https://generativelanguage.googleapis.com/v1beta/openai/'};
 const failure='Japanese translation provider returned HTTP 503';
 for(const previous of [undefined,'primary','fallback','arbitrary']){
  assert.equal(selectTranslationModel(env,{translationModel:previous,lastError:failure}),previous==='fallback'?'primary':'fallback');
  for(const lastError of [null,'Japanese translation provider returned HTTP 429','YouTube 503']){
   assert.equal(selectTranslationModel(env,{translationModel:previous,lastError}),previous==='fallback'?'fallback':'primary');
  }
  for(const base of ['https://api.openai.com/v1','https://generativelanguage.googleapis.com.evil.test/','http://generativelanguage.googleapis.com/','https://user@generativelanguage.googleapis.com/']){
   assert.equal(selectTranslationModel({...env,SEO_AI_BASE_URL:base},{translationModel:previous,lastError:failure}),'primary');
  }
 }
 assert.equal(selectTranslationModel({...env,SEO_AI_FALLBACK_MODEL:'primary'},{lastError:failure}),'primary');
});

test('public-first localization prioritizes viewer-facing videos within the existing run cap', async () => {
 const store=memoryStore({enabled:true});
 const make=(id,privacyStatus,localizations={})=>({id,etag:'etag-'+id,status:{privacyStatus},snippet:{channelId:CHANNEL_ID,title:'Gameplay',description:'Original'},localizations});
 const videos=[make('aaaaaaaaaaa','private'),make('bbbbbbbbbbb','unlisted'),make('ccccccccccc','public'),make('ddddddddddd','public',{ja:{title:'既存',description:'保存'}}),make('eeeeeeeeeee','public')];
 const {youtube,updates}=connectedYouTube({channel:{id:CHANNEL_ID,etag:'channel-etag',title:'Saevond',description:'Profile',localizations:{ja:{title:'既存',description:'保存'}}},videos});
 const worker=createJapaneseLocalizationWorker({store,youtube,env:{SEO_AI_API_KEY:'configured',SEO_AI_MODEL:'test-model'},translate,runUpdateLimit:2,now:()=>FIXED_NOW,logger:{error(){}}});
 const result=await worker.run();
 assert.equal(result.updatesToday,2);
 assert.deepEqual(updates.map(u=>u.expected.id),['ccccccccccc','eeeeeeeeeee']);
});
test('visibility prioritization preserves membership and stable ordering in each tier',()=>{
 const {prioritizeLocalizationCandidates}=require('../src/japanese-localization-worker');
 const items=[{id:'p1',status:{privacyStatus:'private'}},{id:'u1',status:{privacyStatus:'unlisted'}},{id:'x1'},{id:'a1',status:{privacyStatus:'public'}},{id:'a2',status:{privacyStatus:'public'}},{id:'p2',status:{privacyStatus:'private'}}];
 assert.deepEqual(prioritizeLocalizationCandidates(items).map(v=>v.id),['a1','a2','u1','p1','x1','p2']);
 assert.deepEqual(items.map(v=>v.id),['p1','u1','x1','a1','a2','p2']);
});

test('partial valid video batch saves valid items and retains page cursor and retry hold',async()=>{
 const store=memoryStore({enabled:true});
 const {youtube,updates}=connectedYouTube({
  channel:{id:CHANNEL_ID,etag:'channel',title:'Channel',description:'Gaming',localizations:{ja:{title:'日本語',description:'説明'}}},
  videos:['aaaaaaaaaaa','bbbbbbbbbbb','ccccccccccc'].map(id=>({id,etag:id,snippet:{channelId:CHANNEL_ID,title:'Gameplay',description:'Gameplay description'},localizations:{}}))
 });
 let calls=0;
 const worker=createJapaneseLocalizationWorker({store,youtube,env:{SEO_AI_API_KEY:'configured',SEO_AI_MODEL:'test'},now:()=>FIXED_NOW,logger:{error(){}},translate:async(entries,opts)=>{
  calls++;assert.equal(opts.allowPartialValidation,true);
  const error=Object.assign(new Error('Japanese translation batch contains invalid items; retry pending items later'),{status:422,partialTranslations:[japaneseResult(entries[0]),japaneseResult(entries[2])]});
  throw error;
 }});
 const state=await worker.run();
 assert.equal(calls,1);
 assert.equal(state.status,'error');
 assert.equal(state.videoPageToken,null);
 assert.equal(state.totalUpdated,2);
 assert.equal(state.lastRun.videos,2);
 assert.ok(Date.parse(state.retryAfter)>FIXED_NOW);
 assert.deepEqual(updates.map(x=>x.expected.id),['aaaaaaaaaaa','ccccccccccc']);
 await worker.run();
 assert.equal(calls,1);
});

test('bilingual playlist lifecycle works during 503 provider hold and preserves retry deadline',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w';
 const retryAfter=new Date(FIXED_NOW+86400000).toISOString();
 const store=memoryStore({enabled:true,status:'error',retryAfter,lastError:'Japanese translation provider returned HTTP 503'});
 let item={id:'PL1',etag:'p1',channelId:target,title:'GTA 6',description:'',defaultLanguage:'en',privacyStatus:'public',localizations:{}};
 let calls=0;
 const {planBilingualGamePlaylist}=require('../src/bilingual-game-playlists');
 const youtube={async channelSeo(){return {id:target};},async listOwnedPlaylists(){return [structuredClone(item)];},
  async updateBilingualGamePlaylistLocalization(expected){
   calls++;assert.equal(expected.etag,item.etag);
   const plan=planBilingualGamePlaylist(item);
   item={...item,localizations:{...item.localizations,...plan.patch}};
   return {changed:true,plan};
  }};
 const worker=createJapaneseLocalizationWorker({store,youtube,targetChannelId:target,now:()=>FIXED_NOW,logger:{},
  translate:async()=>{throw Error('provider must not be called');}});
 const result=await worker.run();
 assert.equal(result.retryAfter,retryAfter);assert.equal(result.verifiedTotal,1);assert.equal(result.totalUpdated,1);
 assert.equal(result.bilingualLastRun.verified,1);assert.equal(calls,1);assert.equal(item.localizations.ja.title,'グランド・セフト・オートVI');
 assert.equal(item.localizations.en.title,'GTA 6');
 await worker.run();assert.equal(calls,1);
});

test('provider-only timeout and 429 allow bounded local work without clearing holds',async()=>{
 const {isTranslationProviderHold}=require('../src/japanese-localization-worker');
 const target='UC8C-RJ78JgAYHcNzptz2r7w',retryAfter=new Date(FIXED_NOW+86400000).toISOString();
 for(const lastError of ['Japanese translation provider returned HTTP 429','Japanese translation provider request failed: The operation was aborted due to timeout','YouTube Data API quota paused until tomorrow','Japanese video inventory channel identity mismatch']){
  const store=memoryStore({enabled:true,status:'error',retryAfter,lastError});
  let reads=0;
  const youtube={async channelSeo(){reads++;return {id:target};},async listOwnedPlaylists(){return [];},async updateBilingualGamePlaylistLocalization(){throw Error('no candidates');}};
  const worker=createJapaneseLocalizationWorker({store,youtube,targetChannelId:target,now:()=>FIXED_NOW,logger:{},translate:async()=>{throw Error('provider must not be called');}});
  const result=await worker.run();
  assert.equal(reads,isTranslationProviderHold(lastError)?1:0);
  assert.equal(result.retryAfter,retryAfter);
  assert.equal(result.lastError,lastError);
 }
});

test('localization inventory reuses a bounded read during provider hold and performs no writes',async()=>{
 const target='UC8C-RJ78JgAYHcNzptz2r7w',retryAfter=new Date(FIXED_NOW+86400000).toISOString();
 const store=memoryStore({enabled:true,status:'error',retryAfter,lastError:'Japanese translation provider returned HTTP 429'});
 const ids=['aaaaaaaaaaa','bbbbbbbbbbb'];
 let reserved=0,reads=0,saved=0;
 store.reserveLocalizationInventoryBatch=async(channel,date)=>{assert.equal(channel,target);assert.match(date,/^\d{4}-\d{2}-\d{2}$/);return reserved++?[]:ids;};
 const rows=ids.map(id=>({id,snippet:{channelId:target,title:'Original',description:'Original'},status:{privacyStatus:'public'},amaanaLocalizationObserved:true}));
 store.recordLocalizationObservations=async(channel,items)=>{assert.equal(channel,target);assert.deepEqual(items,rows);saved+=items.length;return items.length;};
 const youtube={async videoMetadata(requested){assert.deepEqual(requested,ids);reads++;return rows;}};
 const worker=createJapaneseLocalizationWorker({store,youtube,targetChannelId:target,now:()=>FIXED_NOW,logger:{},translate:async()=>{throw Error('provider must not be called');}});
 const result=await worker.run();assert.equal(result.retryAfter,retryAfter);assert.equal(reads,1);assert.equal(saved,2);assert.equal(result.totalUpdated,0);
 await worker.run();assert.equal(reads,1);
});

test('Japan market priority is date bounded, public only and distinguishes GTA versions',()=>{
 const {japaneseMarketPriority,prioritizeLocalizationCandidates}=require('../src/japanese-localization-worker');
 const now=Date.parse('2026-12-14T12:00:00Z');
 const make=(title,privacyStatus='public')=>({snippet:{title},status:{privacyStatus}});
 const gta6=make('GTA VI exploration'),gta5=make('Grand Theft Auto V racing'),apex=make('エーペックスレジェンズ'),privateGta=make('GTA 6','private'),unknown=make('Unknown game');
 assert.equal(japaneseMarketPriority(gta6,now),100);
 assert.equal(japaneseMarketPriority(gta5,now),6);
 assert.equal(japaneseMarketPriority(apex,now),100);
 assert.equal(japaneseMarketPriority(privateGta,now),0);
 assert.equal(japaneseMarketPriority(make('GTA VI vs GTA V'),now),0);
 assert.equal(japaneseMarketPriority(gta6,Date.parse('2027-01-11T00:00:00Z')),0);
 assert.equal(japaneseMarketPriority(gta6,Date.parse('2026-12-10T23:59:59Z')),0);
 assert.deepEqual(prioritizeLocalizationCandidates([unknown,gta5,privateGta,gta6,apex],{marketEnabled:true,now}),[gta6,apex,gta5,unknown,privateGta]);
 assert.deepEqual(prioritizeLocalizationCandidates([unknown,gta5,gta6]),[unknown,gta5,gta6]);
});

test('protect Studio-confirmed Japanese profile when API omits it and continue video work', async () => {
  const {youtube,updates}=connectedYouTube({
    channel:{id:'UC8C-RJ78JgAYHcNzptz2r7w',etag:'v',title:'saevond',description:'Gaming',localizations:{}},
    videos:[{id:'aaaaaaaaaaa',etag:'a',snippet:{channelId:CHANNEL_ID,title:'Video A',description:'Gameplay'}}]
  });
  const worker=createJapaneseLocalizationWorker({
    store:memoryStore({enabled:true}),youtube,translate,now:()=>FIXED_NOW,
    env:{SEO_AI_API_KEY:'configured',SEO_AI_MODEL:'test-model'}
  });
  const result=await worker.run();
  assert.equal(result.status,'monitoring');
  assert.deepEqual(updates.map(u=>u.kind),['video']);
});
