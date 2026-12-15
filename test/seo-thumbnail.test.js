const test = require('node:test');
const assert = require('node:assert/strict');
const { createSeoPublisher } = require('../src/seo-publish');
const SEO_AUTOPILOT_VERSION = require('../src/seo-autopilot-version');
const { execFileSync } = require('node:child_process');
// A real encoded fixture; the publisher must no longer accept four marker bytes.
const jpegFixture = execFileSync(require('ffmpeg-static'), [
  '-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=blue:s=640x360',
  '-frames:v','1','-threads','1','-c:v','mjpeg','-f','image2pipe','pipe:1'
], { maxBuffer: 2 * 1024 * 1024, timeout: 30000 });


function makeItem(index, privacyStatus = 'public') {
  const videoId = 'thumb' + String(index).padStart(6, '0');
  const source = {
    title: 'ARC Raiders floating raider ' + index,
    description: 'Gameplay details from the ARC Raiders match with the floating raider encounter. '.repeat(2),
    tags: ['ARC Raiders', 'gameplay'],
    channelId: 'channel-1',
    privacyStatus,
    durationSeconds: 180
  };
  return {
    videoId, status: 'needs_review', generatedAt: '2026-10-02T00:00:00.000Z',
    source, context: { takeaways: '' }, analysis: null,
    package: {
      primaryKeyword: 'ARC Raiders',
      titles: { hybrid: ['ARC Raiders floating raider encounter'] },
      thumbnails: [{ visual: 'Use the current gameplay image', overlay: 'FLOATING RAIDER',
        palette: 'Black, yellow, and white', hook: 'The unexpected movement' }],
      hook: 'ARC Raiders gameplay shows the floating raider encounter.',
      paragraphs: ['The existing video description identifies the match and its gameplay context.'],
      tags: ['ARC Raiders', 'gameplay'],
      hashtags: ['#ARCRaiders'],
      missingEvidence: ['Three verified chapter markers are needed']
    },
    applied: null,
    autoResult: null
  };
}

function responseImage() {
  return new Response(Buffer.from('source-image'), {
    headers: { 'content-type': 'image/jpeg' }
  });
}

function makeHarness(count, options = {}) {
  const rows = new Map();
  const live = new Map();
  for (let i = 0; i < count; i += 1) {
    const row = makeItem(i, options.privacy?.[i] || 'public');
    rows.set(row.videoId, row);
    live.set(row.videoId, {
      snippet: { ...row.source, categoryId: '20', liveBroadcastContent: 'none',
        thumbnails: { high: { url: 'https://i.ytimg.com/vi/' + row.videoId + '/hqdefault.jpg',
          width: 480, height: 360 } } },
      status: { privacyStatus: row.source.privacyStatus }
    });
  }
  let dailyWrites = 0;
  let metadataWrites = 0;
  let thumbnailWrites = 0;
  let thumbnailRenderOptions = null;
  const store = {
    listSeoAutoCandidates: async (limit = 20) => [...rows.values()].filter((row) =>
      row.source.privacyStatus === 'public' && row.package &&
      (!row.autoResult || row.autoResult.state === 'retry' ||
       row.autoResult.thumbnailState === 'retry' ||
       row.autoResult.packageGeneratedAt !== row.generatedAt ||
       row.autoResult.thumbnailState == null))
      .slice(0, limit).map((row) => ({ videoId: row.videoId })),
    getSeoVideo: async (videoId) => rows.get(videoId),
    getSeoSyncState: async () => ({ channelId: 'channel-1' }),
    seoUpdatesToday: async () => dailyWrites,
    markSeoApplied: async (videoId, applied) => {
      rows.get(videoId).applied = applied;
      dailyWrites += 1;
      metadataWrites += 1;
    },
    upsertSeoVideo: async (videoId, source) => { rows.get(videoId).source = source; },
    markSeoAutoResult: async (videoId, result) => { rows.get(videoId).autoResult = result; }
  };
  const youtube = {
    ownedChannel: async () => ({ id: 'channel-1' }),
    assertTargetChannel: async () => {},
    getVideo: async (videoId) => {
      const item = live.get(videoId);
      return { etag: 'etag-' + videoId, snippet: { ...item.snippet, thumbnails: item.snippet.thumbnails },
        status: { ...item.status } };
    },
    updateVideoSeo: async (videoId, video, edit) => {
      assert.equal(Object.hasOwn(edit, 'status'), false);
      assert.equal(video.status.privacyStatus, 'public');
      Object.assign(live.get(videoId).snippet, edit);
      metadataWrites += 0;
    },
    setThumbnail: async (videoId, filePath) => {
      assert.equal(live.get(videoId).status.privacyStatus, 'public');
      assert.equal((await require('node:fs/promises').readFile(filePath))[0], 0xff);
      thumbnailWrites += 1;
      if (options.failFirstThumbnail?.has(videoId) && !options.failed?.has(videoId)) {
        options.failed?.add(videoId);
        const error = new Error('YouTube rate limit');
        error.status = 429;
        throw error;
      }
    }
  };
  const publisher = createSeoPublisher({
    store, youtube,
    fetchImpl: options.fetchImpl || (async () => responseImage()),
    renderThumbnail: async (_input, output, renderOptions) => {
      thumbnailRenderOptions = renderOptions;
      await require('node:fs/promises').writeFile(output, jpegFixture);
    },
    logger: { info() {}, warn() {} }
  });
  return { rows, live, store, youtube, publisher,
    get dailyWrites() { return dailyWrites; },
    resetDay() { dailyWrites = 0; },
    get metadataWrites() { return metadataWrites; },
    get thumbnailWrites() { return thumbnailWrites; },
    get thumbnailRenderOptions() { return thumbnailRenderOptions; }
  };
}

test('rates all concepts and applies the highest grounded thumbnail option', async () => {
  const h = makeHarness(1);
  const row = h.rows.get('thumb000000');
  row.source.description += ' The Seed Vault fight follows the floating raider during extraction.';
  row.source.tags.push('Seed Vault');
  row.package.thumbnails = [
    { visual: 'Blueprint close-up', overlay: 'RAREST BLUEPRINT',
      palette: 'Gold and black', hook: 'Rare blueprint found' },
    { visual: 'Seed Vault extraction scene', overlay: 'SEED VAULT',
      palette: 'Bright amber against dark blue', hook: 'The fight reaches the Seed Vault' },
    { visual: 'Floating raider gameplay', overlay: 'FLOATING RAIDER',
      palette: 'Cyan and amber', hook: 'Unexpected movement' }
  ];
  h.live.get(row.videoId).snippet.thumbnails = {
    maxres: { url: 'https://i.ytimg.com/vi/' + row.videoId + '/maxresdefault.jpg' },
    uhd: { url: 'https://i.ytimg.com/vi/' + row.videoId + '/uhddefault.jpg' }
  };
  Object.assign(h.live.get('thumb000000').snippet, row.source);

  const result = await h.publisher.publishVideo(row.videoId);

  assert.equal(result.thumbnailState, 'applied');
  assert.equal(result.thumbnailHeadline, 'SEED VAULT');
  assert.equal(result.thumbnailSelection.option, 2);
  assert.equal(result.thumbnailSelection.method, 'evidence_readability_heuristic');
  assert.ok(result.thumbnailSelection.score >= 60);
  assert.equal(h.thumbnailRenderOptions.sourceWidth, 3840);
  assert.equal(h.thumbnailRenderOptions.sourceHeight, 2160);
  assert.equal(h.thumbnailWrites, 1);
  assert.equal(row.source.privacyStatus, 'public');
});

test('legacy context skips are rechecked and long public descriptions receive SEO plus a grounded thumbnail', async () => {
  const row = makeItem(0);
  row.autoResult = {
    state: 'skipped',
    reason: 'Video analysis or owner supplied video context is required for automatic publishing',
    packageGeneratedAt: row.generatedAt
  };
  const h = makeHarness(1);
  h.rows.set(row.videoId, row);
  h.live.set(row.videoId, {
    snippet: { ...row.source, categoryId: '20', liveBroadcastContent: 'none',
      thumbnails: { high: { url: 'https://i.ytimg.com/vi/' + row.videoId + '/hqdefault.jpg',
        width: 480, height: 360 } } },
    status: { privacyStatus: 'public' }
  });
  let stored;
  h.store.markSeoAutoResult = async (_id, result) => { stored = result; row.autoResult = result; };
  await h.publisher.publishVideo(row.videoId);
  assert.equal(row.source.privacyStatus, 'public');
  assert.equal(row.applied.privacyStatus, 'public');
  assert.equal(stored.state, 'applied');
  assert.equal(stored.thumbnailState, 'applied');
  assert.equal(stored.thumbnailHeadline, 'FLOATING RAIDER');
  assert.equal(h.metadataWrites, 1);
  assert.equal(h.thumbnailWrites, 1);
});

test('untrusted thumbnail URLs are rejected without fetching them', async () => {
  let fetchCalls = 0;
  const h = makeHarness(1, { fetchImpl: async () => { fetchCalls += 1; return responseImage(); } });
  h.live.get('thumb000000').snippet.thumbnails.high.url = 'https://attacker.example/image.jpg';
  const result = await h.publisher.publishVideo('thumb000000');
  assert.equal(result.state, 'applied');
  assert.equal(result.thumbnailState, 'skipped');
  assert.match(result.thumbnailReason, /not served by YouTube/i);
  assert.equal(fetchCalls, 0);
  assert.equal(h.metadataWrites, 1);
  assert.equal(h.thumbnailWrites, 0);
});

test('thumbnail download HTTP 429 retries without repeating the metadata write', async () => {
  let cooling = true;
  const h = makeHarness(1, { fetchImpl: async () => cooling
    ? new Response('rate limited', { status: 429 })
    : responseImage() });
  const first = await h.publisher.publishVideo('thumb000000');
  assert.equal(first.state, 'applied');
  assert.equal(first.thumbnailState, 'retry');
  assert.equal(h.metadataWrites, 1);
  cooling = false;
  const second = await h.publisher.publishVideo('thumb000000');
  assert.equal(second.state, 'applied');
  assert.equal(second.thumbnailState, 'applied');
  assert.equal(h.metadataWrites, 1);
  assert.equal(h.thumbnailWrites, 1);
});

test('a live video that is no longer public receives no automatic writes', async () => {
  const h = makeHarness(1);
  h.live.get('thumb000000').status.privacyStatus = 'private';
  const result = await h.publisher.publishVideo('thumb000000');
  assert.equal(result.state, 'skipped');
  assert.equal(result.thumbnailState, 'skipped');
  assert.equal(h.metadataWrites, 0);
  assert.equal(h.thumbnailWrites, 0);
  assert.equal(h.live.get('thumb000000').status.privacyStatus, 'private');
});

test('private and unlisted videos never receive SEO or thumbnail writes', async () => {
  for (const privacyStatus of ['private', 'unlisted']) {
    const h = makeHarness(1, { privacy: { 0: privacyStatus } });
    await h.publisher.publishVideo('thumb000000');
    assert.equal(h.metadataWrites, 0);
    assert.equal(h.thumbnailWrites, 0);
    assert.equal(h.live.get('thumb000000').status.privacyStatus, privacyStatus);
  }
});

test('already-applied SEO can retry a transient thumbnail failure without repeating metadata', async () => {
  const h = makeHarness(1, { failFirstThumbnail: new Set(['thumb000000']), failed: new Set() });
  const row = h.rows.get('thumb000000');
  row.autoResult = { state: 'applied', packageGeneratedAt: row.generatedAt,
    autopilotVersion: SEO_AUTOPILOT_VERSION, thumbnailState: 'retry',
    at: '2026-10-03T00:00:00.000Z' };
  row.applied = { title: 'ARC Raiders floating raider 0', description: row.source.description,
    tags: row.source.tags, at: '2026-10-03T00:00:00.000Z', privacyStatus: 'public' };
  const first = await h.publisher.publishVideo(row.videoId);
  assert.equal(first.state, 'applied');
  assert.equal(first.thumbnailState, 'retry');
  assert.equal(h.metadataWrites, 0);
  const second = await h.publisher.publishVideo(row.videoId);
  assert.equal(second.state, 'applied');
  assert.equal(second.thumbnailState, 'applied');
  assert.equal(h.metadataWrites, 0);
  assert.equal(h.thumbnailWrites, 2);
});

test('public backlog drains in daily batches and remains idempotent over a two-year horizon', async () => {
  const previousLimit = process.env.SEO_AUTO_DAILY_LIMIT;
  process.env.SEO_AUTO_DAILY_LIMIT = '15';
  const privacy = { 130: 'private', 131: 'unlisted' };
  const h = makeHarness(132, { privacy });
  const appliedByDay = [];
  try {
    for (let day = 0; day < 730; day += 1) {
      h.resetDay();
      const beforeMeta = h.metadataWrites;
      const beforeThumb = h.thumbnailWrites;
      await h.publisher.publishPending(50);
      const metadataToday = h.metadataWrites - beforeMeta;
      const thumbnailsToday = h.thumbnailWrites - beforeThumb;
      assert.ok(metadataToday <= 15);
      assert.ok(thumbnailsToday <= 15);
      assert.equal(h.dailyWrites, metadataToday);
      if (day < 3) appliedByDay.push(metadataToday);
      else if (day < 8) assert.equal(metadataToday, 15);
      else if (day === 8) assert.equal(metadataToday, 10);
      else assert.equal(metadataToday, 0);
    }
  } finally {
    if (previousLimit === undefined) delete process.env.SEO_AUTO_DAILY_LIMIT;
    else process.env.SEO_AUTO_DAILY_LIMIT = previousLimit;
  }
  assert.deepEqual(appliedByDay, [15, 15, 15]);
  assert.equal(h.metadataWrites, 130);
  assert.equal(h.thumbnailWrites, 130);
  assert.equal([...h.live.values()].filter((video) => video.status.privacyStatus === 'public').length, 130);
  assert.equal(h.live.get('thumb000130').status.privacyStatus, 'private');
  assert.equal(h.live.get('thumb000131').status.privacyStatus, 'unlisted');
});

test('durable thumbnail intent prevents duplicate edits after package regeneration', async () => {
  const h=makeHarness(1);
  const row=h.rows.get('thumb000000');
  let persisted=null;
  h.store.claimThumbnailIntent=async(channelId,videoId,quality)=>{
    assert.equal(channelId,'channel-1');assert.equal(videoId,row.videoId);assert.equal(quality.geometryVerified,true);
    if(persisted)return null;
    persisted='claimed';return {channelId,videoId,token:'fixture'};
  };
  h.store.finishThumbnailIntent=async(intent,state)=>{assert.equal(persisted,'claimed');persisted=state;return true;};
  assert.equal((await h.publisher.publishVideo(row.videoId)).thumbnailState,'applied');
  assert.equal(persisted,'accepted');assert.equal(h.thumbnailWrites,1);
  row.generatedAt='2026-10-04T00:00:00.000Z';
  row.autoResult=null;
  const second=await h.publisher.publishVideo(row.videoId);
  assert.equal(second.thumbnailState,'skipped');assert.match(second.thumbnailReason,/duplicate editing/);
  assert.equal(h.thumbnailWrites,1);
});
test('an ambiguous thumbnail upload is held rather than repeated', async () => {
  const h=makeHarness(1);
  const row=h.rows.get('thumb000000');let persisted=null,attempts=0;
  h.store.claimThumbnailIntent=async()=>{if(persisted)return null;persisted='claimed';return{token:'fixture'};};
  h.store.finishThumbnailIntent=async(intent,state)=>{persisted=state;return true;};
  h.youtube.setThumbnail=async()=>{attempts++;throw Object.assign(Error('connection lost'),{code:'ECONNRESET'});};
  assert.equal((await h.publisher.publishVideo(row.videoId)).thumbnailState,'retry');
  assert.equal(persisted,'uncertain');
  const second=await h.publisher.publishVideo(row.videoId);
  assert.equal(second.thumbnailState,'skipped');assert.equal(attempts,1);
});

require('node:test').test('owned creative budget denial stops all thumbnail network and rendering activity',async t=>{
 const assert=require('node:assert/strict');
 const {uploadSeoThumbnail}=require('../src/seo-publish');
 const old=process.env.AMAANA_GEMMA_WORKERS;process.env.AMAANA_GEMMA_WORKERS='true';
 t.after(()=>{if(old===undefined)delete process.env.AMAANA_GEMMA_WORKERS;else process.env.AMAANA_GEMMA_WORKERS=old;});
 const channelId='UC8C-RJ78JgAYHcNzptz2r7w',videoId='abcdefghijk',title='ARC Raiders extraction';
 const video={snippet:{channelId,title},status:{privacyStatus:'public'}};
 const item={source:{channelId,title,privacyStatus:'public',viewCount:1200}};
 let calls=0;
 const forbidden=async()=>{calls++;throw Error('unexpected work');};
 for(const status of ['review_budget_deferred','review_already_claimed','review_unavailable']){
  const result=await uploadSeoThumbnail(videoId,video,item,{store:{lumenRenderAdmission:async()=>status},
   youtube:{setThumbnail:forbidden},fetchImpl:forbidden,renderThumbnail:forbidden,selection:{headline:'EXTRACTION',language:'en'}});
  assert.equal(result.reason,'Creative thumbnail held: '+status);
 }
 assert.equal(calls,0);
});
