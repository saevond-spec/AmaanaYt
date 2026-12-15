const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../src/store');

test('candidate scan requeues results written by an older autopilot version', async () => {
  const calls = [];
  const previousGemma = process.env.AMAANA_GEMMA_WORKERS;
  const previousKey = process.env.AMAANA_GEMMA_API_KEY;
  process.env.AMAANA_GEMMA_WORKERS = 'false';
  const originalQuery = store.pool.query;
  const originalConnect = store.pool.connect;
  store.pool.connect = async () => ({ query: (...args) => store.pool.query(...args), release() {} });
  store.pool.query = async (...args) => {
    calls.push(args);
    return { rows: [] };
  };
  try {
    const rows = await store.listSeoAutoCandidates(20, 'public-seo-metadata-test-v2');
    assert.deepEqual(rows, []);
    const candidateQuery = calls.find(([query]) =>
      String(query).includes('SELECT video_id AS "videoId"'));
    assert.ok(candidateQuery, 'candidate SQL should execute');
    assert.match(candidateQuery[0],
      /auto_result->>'autopilotVersion'\s+IS DISTINCT FROM \$1/);
    assert.match(candidateQuery[0],
      /auto_result->>'state' = 'skipped'[\s\S]*INTERVAL '24 hours'/);
    assert.match(candidateQuery[0], /metadata catalog is incomplete/i);
    assert.deepEqual(candidateQuery[1], ['public-seo-metadata-test-v2', false, false]);
    assert.match(candidateQuery[0], /\$2::boolean AND auto_result->>'state' = 'skipped'/);
    await store.listSeoAutoCandidates(20, 'public-seo-metadata-test-v2', true);
    const completeQuery = calls.filter(([query]) =>
      String(query).includes('SELECT video_id AS "videoId"')).at(-1);
    assert.deepEqual(completeQuery[1], ['public-seo-metadata-test-v2', true, false]);
    process.env.AMAANA_GEMMA_WORKERS = 'true';
    process.env.AMAANA_GEMMA_API_KEY = 'test-placeholder';
    await store.listSeoAutoCandidates(20, 'public-seo-metadata-test-v2', true);
    const creativeQuery = calls.filter(([query]) => String(query).includes('SELECT video_id AS "videoId"')).at(-1);
    assert.deepEqual(creativeQuery[1], ['public-seo-metadata-test-v2', true, true]);
    assert.ok(creativeQuery[0].includes('$3::boolean'));
    assert.ok(creativeQuery[0].includes('thumbnailReviewEligible'));
  } finally {
    if(previousGemma===undefined) delete process.env.AMAANA_GEMMA_WORKERS; else process.env.AMAANA_GEMMA_WORKERS=previousGemma;
    if(previousKey===undefined) delete process.env.AMAANA_GEMMA_API_KEY; else process.env.AMAANA_GEMMA_API_KEY=previousKey;
    store.pool.query = originalQuery;
    store.pool.connect = originalConnect;
  }
});
