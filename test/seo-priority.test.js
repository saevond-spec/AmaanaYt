const { test } = require('node:test');
const assert = require('node:assert/strict');
const { prioritizeSeoAutoCandidates } = require('../src/seo-priority');
const store = require('../src/store');

test('publish queue puts ready low-view videos first and unknown counts last', () => {
  const candidates = [
    { videoId: 'review-low', status: 'needs_review', missingEvidenceCount: 3, viewCount: '2', generatedAt: '2025-01-01T00:00:00Z' },
    { videoId: 'ready-unknown', status: 'ready', viewCount: null, generatedAt: '2025-01-01T00:00:00Z' },
    { videoId: 'ready-high', status: 'ready', viewCount: '1000', generatedAt: '2025-01-01T00:00:00Z' },
    { videoId: 'review-unknown', status: 'needs_review', missingEvidenceCount: 0, viewCount: 'invalid', generatedAt: '2025-01-01T00:00:00Z' },
    { videoId: 'ready-nine', status: 'ready', viewCount: '9', generatedAt: '2025-02-01T00:00:00Z' },
    { videoId: 'review-lowest', status: 'needs_review', missingEvidenceCount: 0, viewCount: '0', generatedAt: '2026-01-01T00:00:00Z' }
  ];
  const originalOrder = candidates.map(({ videoId }) => videoId);

  const result = prioritizeSeoAutoCandidates(candidates);

  assert.deepEqual(result.map(({ videoId }) => videoId), [
    'ready-nine', 'ready-high', 'ready-unknown', 'review-lowest', 'review-low', 'review-unknown'
  ]);
  assert.deepEqual(candidates.map(({ videoId }) => videoId), originalOrder);
});

test('view counts sort numerically and the result limit applies after priority sorting', () => {
  const candidates = [
    { videoId: 'views-100', status: 'ready', viewCount: '100' },
    { videoId: 'views-9', status: 'ready', viewCount: '9' },
    { videoId: 'views-12', status: 'ready', viewCount: '12' }
  ];

  assert.deepEqual(prioritizeSeoAutoCandidates(candidates, 2).map(({ videoId }) => videoId),
    ['views-9', 'views-12']);
  assert.deepEqual(prioritizeSeoAutoCandidates([], 20), []);
});

test('fresh uploads outrank the archive so new packages do not wait behind old low-view items', () => {
  const now = Date.parse('2026-10-19T12:00:00Z');
  const candidates = [
    { videoId: 'archive-ready-zero', status: 'ready', viewCount: '0',
      publishedAt: '2022-01-01T00:00:00Z' },
    { videoId: 'fresh-private-review', status: 'needs_review', viewCount: null,
      publishedAt: '2026-10-19T09:00:00Z' },
    { videoId: 'fresh-public-ready', status: 'ready', viewCount: '12',
      publishedAt: '2026-10-18T09:00:00Z' }
  ];
  assert.deepEqual(prioritizeSeoAutoCandidates(candidates, 2, now)
    .map(({ videoId }) => videoId), ['fresh-private-review', 'fresh-public-ready']);
});

test('database queues put fresh uploads first and keep automatic publishing public-only', async (t) => {
  const originalQuery = store.pool.query;
  const originalConnect = store.pool.connect;
  store.pool.connect = async () => ({ query: (...args) => store.pool.query(...args), release() {} });
  const calls = [];
  store.pool.query = async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [] };
  };
  t.after(() => { store.pool.query = originalQuery; store.pool.connect = originalConnect; });

  await store.listSeoVideos();
  await store.upsertSeoVideo('video-1', { title: 'Updated title', description: 'Updated description',
    tags: ['ARC Raiders'], privacyStatus: 'public', channelId: 'channel-1', durationSeconds: 180 });
  await store.claimSeoVideo('channel-1');
  await store.seoQueueEligibility('channel-1');
  await store.listSeoAutoCandidates();
  await store.listSeoNeedsAnalysis();

  const sql = calls.map(({ sql }) => sql);
  const dashboard = sql.find((query) =>
    query.includes('SELECT p.video_id AS "videoId", p.source, p.context, p.package, p.status'));
  const generation = sql.find((query) => query.includes('WITH candidate AS'));
  const autoPublish = sql.find((query) => query.includes('SELECT video_id AS "videoId", status'));
  const analysis = sql.find((query) =>
    query.includes('FROM amaana_seo_packages p') && query.includes('LEFT JOIN amaana_video_analysis_failures f') && query.includes('p.generated_at::text AS "generatedAt"'));
  const upsert = sql.find((query) => query.includes('INSERT INTO amaana_seo_packages (video_id, source)'));

  assert.ok(dashboard?.includes("p.source->>'privacyStatus' = 'public' THEN 0 ELSE 1 END"));
  assert.ok(dashboard?.includes("INTERVAL '14 days'"));
  assert.ok(dashboard?.includes("THEN (p.source->>'viewCount')::numeric"));
  assert.ok(generation?.includes("source->>'privacyStatus' IN ('public', 'private', 'unlisted')"));
  assert.ok(generation?.includes("source->>'privacyStatus' = 'public' OR"));
  assert.ok(generation?.includes("INTERVAL '14 days'"));
  assert.ok(generation?.includes("THEN (source->>'viewCount')::numeric"));
  assert.ok(generation?.includes("source->>'channelId' = $2"));
  assert.ok(generation?.includes("CASE WHEN last_attempt_at >= date_trunc('day'"));
  const eligibility = sql.find(query => query.includes('WITH active AS') && query.includes('"runnableNow"'));
  assert.ok(eligibility?.includes('eligible IS NOT TRUE'));
  assert.ok(eligibility?.includes('"notAttemptedToday"'));
  assert.ok(eligibility?.includes('"retryDeferred"'));
  assert.ok(autoPublish?.includes('AS "viewCount"'));
  assert.ok(autoPublish?.includes('AS "publishedAt"'));
  assert.ok(autoPublish?.includes("INTERVAL '24 hours'"));
  assert.ok(autoPublish?.includes('metadata catalog is incomplete'));
  assert.ok(upsert?.includes('IS DISTINCT FROM (EXCLUDED.source->>'));
  assert.ok(upsert?.includes("THEN 'queued' ELSE amaana_seo_packages.status END"));
  assert.ok(upsert?.includes('amaana_seo_packages.applied->>'));
  assert.ok(analysis?.includes("THEN (p.source->>'viewCount')::numeric"));
  assert.ok(analysis?.includes("p.source->>'privacyStatus' = 'public'"));
  assert.ok(analysis?.includes('a.analyzed_at > p.generated_at'));
  assert.ok(analysis?.includes('f.retry_after <= NOW()'));
  assert.ok(analysis?.includes('Script or key takeaways needed'));
});

test('creative reservation prevents starvation without sacrificing more than one metadata slot',()=>{
 const {prioritizeWithCreativeSlot}=require('../src/seo-priority');
 const now=Date.parse('2026-12-15T12:00:00Z'),channelId='UC8C-RJ78JgAYHcNzptz2r7w';
 const low=Array.from({length:1620},(_,i)=>({videoId:'lo'+String(i).padStart(9,'0'),channelId,status:'ready',
  title:'ARC Raiders gameplay',viewCount:'12',publishedAt:new Date(now-3600000).toISOString()}));
 const high=Array.from({length:86},(_,i)=>({videoId:'hi'+String(i).padStart(9,'0'),channelId,status:'ready',
  title:'ARC Raiders extraction',viewCount:String(1000+i*100),thumbnailReviewEligible:true,
  generatedAt:new Date(now-86400000*20).toISOString()}));
 const all=[...low,...high];
 const before=prioritizeSeoAutoCandidates(all,12,now);
 const after=prioritizeWithCreativeSlot(all,12,now);
 assert.equal(before.filter(x=>x.videoId.startsWith('hi')).length,0);
 assert.equal(after.filter(x=>x.videoId.startsWith('hi')).length,1);
 assert.deepEqual(after.slice(1),before.slice(0,11));
 assert.deepEqual(prioritizeWithCreativeSlot(all.map(x=>({...x,thumbnailReviewEligible:false})),12,now),before);
 const foreign=high.map(x=>({...x,channelId:'foreign'}));
 assert.deepEqual(prioritizeWithCreativeSlot([...low,...foreign],12,now),before);
 let remaining=high,scheduled=0;
 for(let day=0;day<30;day++){
  const next=prioritizeWithCreativeSlot([...low,...remaining],12,now+day*86400000);
  const creative=next.find(x=>remaining.some(r=>r.videoId===x.videoId));
  if(creative){scheduled++;remaining=remaining.filter(r=>r.videoId!==creative.videoId);}
 }
 assert.equal(scheduled,30);
 assert.equal(remaining.length,56);
});
