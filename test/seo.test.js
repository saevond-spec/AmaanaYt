const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeContext, normalizeSource, validatePackage, generatePackage,
  descriptionChapters, retryAfterDetails, createModelCircuitBreaker } = require('../src/seo-package');
const { createSeoWorker } = require('../src/seo-worker');
const { youtubeTagCharacters } = require('../src/channel-tags');

const keyword = 'NARAKA BLADEPOINT guide';
const hook = 'NARAKA BLADEPOINT guide: Learn the opening strategy, key moments, and practical moves in this gameplay breakdown for players improving today.';
const source = normalizeSource({
  snippet: { title: 'NARAKA BLADEPOINT match', description: 'An intense match with a final fight.',
    tags: ['NARAKA'], channelId: 'channel-1' },
  contentDetails: { duration: 'PT3M10S' }, status: { privacyStatus: 'private' }
});
const context = normalizeContext({ primaryKeyword: keyword, takeaways: 'Opening, first round, final fight',
  markers: [
    { kind: 'chapter', startSeconds: 0, title: 'Opening' },
    { kind: 'chapter', startSeconds: 42, title: 'First round' },
    { kind: 'chapter', startSeconds: 93, title: 'Final fight' },
    { kind: 'clip', startSeconds: 96, endSeconds: 132, title: 'Final fight' },
    { kind: 'clip', startSeconds: 145, endSeconds: 175, title: 'Reaction' }
  ] }, source.durationSeconds);
const generated = {
  primaryKeyword: keyword,
  titles: {
    search: [`${keyword}: First Fight`, `${keyword}: Match Tips`, `${keyword}: Final Fight`],
    curiosity: ['The Last Fight Changed Everything', 'How Did This Match End?', 'I Almost Missed This Moment'],
    hybrid: ['NARAKA Match: The Final Fight', 'NARAKA Gameplay With a Twist', 'NARAKA Guide: Last Fight']
  },
  thumbnails: [1, 2, 3].map((index) => ({
    visual: `Close crop on frame ${index}`, overlay: 'LAST FIGHT', palette: 'Yellow and violet',
    hook: 'Large final moment'
  })),
  hook,
  paragraphs: ['A gameplay match with a clear opening and final fight for players.', 'Review the sequence and takeaways before your next match.'],
  tags: ['NARAKA', 'NARAKA BLADEPOINT', 'NARAKA BLADEPOINT guide', 'gameplay', 'match', 'fight',
    'opening strategy', 'final fight'],
  hashtags: ['#NARAKA', '#Gameplay', '#Gaming'],
  pinnedComment: 'Which round stood out to you most?',
  communityPost: 'Watch the final fight in my latest match.',
  clipHooks: ['The final fight starts here.', 'Watch the reaction at the end.']
};

test('normalizes text and spoken-audio languages separately and keeps public view counts', () => {
  const normalized = normalizeSource({
    snippet: { title: 'Audio metadata', description: 'English description',
      defaultLanguage: 'en', defaultAudioLanguage: 'ja' },
    statistics: { viewCount: '42' },
    contentDetails: { duration: 'PT30S' },
    status: { privacyStatus: 'public' }
  });
  assert.equal(normalized.defaultLanguage, 'en');
  assert.equal(normalized.defaultAudioLanguage, 'ja');
  assert.equal(normalized.viewCount, '42');
  assert.equal(normalizeSource({ statistics: { viewCount: 'invalid' },
    status: { privacyStatus: 'public' } }).viewCount, null);
  assert.equal(normalizeSource({ statistics: { viewCount: '42' },
    status: { privacyStatus: 'unlisted' } }).viewCount, null);
});

test('VidIQ estimates are stored as directional evidence without holding an unrelated package', () => {
  const marketEvidence = { vidiq: { source: 'vidIQ_MCP_read_only', game: 'NARAKA: BLADEPOINT',
    query: 'NARAKA BLADEPOINT guide gameplay', observedAt: '2026-10-23T16:00:00Z',
    estimatedSearchMetrics: true, policy: 'directional_market_evidence_owner_review_required',
    rows: [{ keyword: 'NARAKA BLADEPOINT guide', estimatedMonthlySearch: { min: 0, max: 749, display: '<750' },
      searchDemandGrowthPct: null, sourceSupport: 'candidate_phrase_overlap', sourceOwnerTokenOverlap: true,
      usedForPackaging: false }] } };
  const pkg = validatePackage(structuredClone(generated), source, context, null, marketEvidence);
  assert.ok(!pkg.missingEvidence.some((item) => /VidIQ/.test(item)));
  assert.equal(pkg.evidence.vidiqObservedAt, marketEvidence.vidiq.observedAt);
  assert.equal(pkg.evidence.vidiqRows[0].estimatedMonthlySearch.max, 749);
});

test('uses only supplied markers for chapters and clips', () => {
  const pkg = validatePackage(generated, source, context);
  assert.equal(pkg.hook.length, 141);
  assert.deepEqual(pkg.chapters, [
    '00:00 - Opening', '00:42 - First round', '01:33 - Final fight'
  ]);
  assert.deepEqual(pkg.shorts.map(({ start, end }) => [start, end]),
    [['01:36', '02:12'], ['02:25', '02:55']]);
  assert.deepEqual(pkg.missingEvidence, []);
  assert.ok(pkg.description.startsWith(hook));
});

test('marks title and substantive description duplicates for owner review', () => {
  const baseline = validatePackage(generated, source, context);
  const duplicate = validatePackage(generated, source, context, null, null, [{
    videoId: 'older-video', title: baseline.titles.hybrid[0], description: baseline.description
  }]);
  assert.deepEqual(duplicate.metadataConflicts.map((item) => item.kind), ['title', 'description']);
  assert.ok(duplicate.missingEvidence.some((warning) => /title closely matches/i.test(warning)));
  assert.ok(duplicate.missingEvidence.some((warning) => /description closely matches/i.test(warning)));
});

test('shorter truthful hooks and focused tags pass, and market provenance is recorded', () => {
  const pkg = validatePackage({ ...generated,
    hook: 'NARAKA BLADEPOINT guide with a final fight from this match.',
    tags: ['NARAKA', 'BLADEPOINT gameplay', 'final fight']
  }, source, context, { summary: 'Observed match' }, {
    observedAt: '2026-10-02T12:00:00Z', samples: [{ id: 'public-1' }]
  });
  assert.equal(pkg.evidence.marketSampleSize, 1);
  assert.equal(pkg.evidence.marketObservedAt, '2026-10-02T12:00:00Z');
  assert.equal(pkg.tags.length, 4);
  assert.equal(pkg.tags[1], '@saevond');
});

test('tag output caps overlong provider lists and restores the exact primary keyword', () => {
  const omittedKeyword = validatePackage({ ...generated,
    tags: ['NARAKA gameplay', 'final fight', 'match guide']
  }, source, context);
  assert.equal(omittedKeyword.tags[0], keyword);
  const differentlyCasedKeyword = validatePackage({ ...generated,
    tags: ['naraka bladepoint guide', 'final fight', 'match guide']
  }, source, context);
  assert.equal(differentlyCasedKeyword.tags[0], keyword);

  const candidates = [keyword, ...Array.from({ length: 14 }, (_value, index) => 'NARAKA term ' + index)];
  const pkg = validatePackage({ ...generated, tags: candidates }, source, context);
  assert.deepEqual(pkg.tags, [keyword, '@saevond', ...candidates.slice(1, 7)]);
  assert.ok(youtubeTagCharacters(pkg.tags) <= 450);

  const longCandidates = [keyword, ...Array(14).fill('x'.repeat(60))];
  const trimmed = validatePackage({ ...generated, tags: longCandidates }, source, context);
  assert.ok(trimmed.tags.length <= 8);
  assert.ok(youtubeTagCharacters(trimmed.tags) <= 450);
  assert.throws(() => validatePackage({ ...generated, tags: Array(31).fill('NARAKA') }, source, context),
    /3–30 focused tag candidates/);
});

test('two-year provider tag-drift simulation keeps all 730 packages valid and focused', () => {
  let generatedPackages = 0;
  let trimmedPackages = 0;
  for (let day = 0; day < 730; day += 1) {
    const candidateCount = 3 + (day % 13);
    const candidates = [];
    if (day % 11 !== 0) candidates.push(keyword);
    for (let index = 0; candidates.length < candidateCount; index += 1) {
      candidates.push(day % 17 === 0 ? 'x'.repeat(60) : 'NARAKA term ' + day + '-' + index);
    }
    const pkg = validatePackage({ ...generated, tags: candidates }, source, context);
    assert.ok(pkg.tags.length >= 3 && pkg.tags.length <= 8);
    assert.equal(pkg.tags[0], keyword);
    assert.ok(pkg.tags.join(',').length <= 450);
    generatedPackages += 1;
    if (candidateCount > 8 || pkg.tags.length < candidateCount || day % 11 === 0) trimmedPackages += 1;
  }
  assert.equal(generatedPackages, 730);
  assert.ok(trimmedPackages > 0);
});

test('live market evidence reaches the prompt as observations without replacing video facts', async () => {
  let prompt;
  await generatePackage(source, context, {
    apiKey: 'unit-test-key', model: 'test-model',
    marketEvidence: { game: 'NARAKA: BLADEPOINT', query: 'NARAKA: BLADEPOINT gameplay',
      observedAt: '2026-10-02T12:00:00Z', windowDays: 7,
      metrics: { sampleCount: 10, medianViewsPerDay: 200, p90ViewsPerDay: 450, confidence: 0.42,
        phraseSuggestionsEligible: true },
      terms: [{ phrase: 'solo parry', score: 0.8, sampleCount: 3 }],
      samples: [{ id: 'sample-1', title: 'NARAKA parry', publishedAt: '2026-10-01T00:00:00Z',
        viewCount: 400, estimatedViewsPerDay: 400 }] },
    fetchImpl: async (_url, options) => {
      prompt = JSON.parse(options.body).messages[1].content;
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) };
    }
  });
  assert.match(prompt, /Market evidence is a sample of recent public YouTube search results/);
  assert.match(prompt, /medianViewsPerDay/);
  assert.match(prompt, /solo parry/);
  assert.match(prompt, /NARAKA parry/);
  assert.match(prompt, /estimatedViewsPerDay/);
  assert.match(prompt, /same-game duration band/);
  assert.match(prompt, /A source share can rise when total views fall/);
  assert.match(prompt, /Opening, first round, final fight/);
});

test('unsupported market phrases are withheld from the model prompt', async () => {
  let prompt;
  const result = await generatePackage(source, context, {
    apiKey: 'unit-test-key', model: 'test-model',
    marketEvidence: { game: 'NARAKA: BLADEPOINT', observedAt: '2026-10-02T12:00:00Z',
      metrics: { sampleCount: 4, phraseSuggestionsEligible: false, phraseSuggestionReason: 'too_few_comparable_samples' },
      terms: [{ phrase: 'unverified trend', score: 0.9, sampleCount: 1 }],
      samples: [{ id: 'sample-1', title: 'unverified trend', viewCount: 3 }] },
    fetchImpl: async (_url, options) => {
      prompt = JSON.parse(options.body).messages[1].content;
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) };
    }
  });
  assert.doesNotMatch(prompt, /unverified trend/);
  assert.match(prompt, /too_few_comparable_samples/);
  assert.deepEqual(result.evidence.marketTerms, []);
  assert.equal(result.evidence.marketPhraseSignal, 'too_few_comparable_samples');
});

test('VidIQ keyword evidence sent to the model is limited to source-supported phrases', async () => {
  let payload;
  await generatePackage(source, context, {
    apiKey: 'unit-test-key', model: 'vidiq-grounding-test',
    marketEvidence: { game: 'NARAKA: BLADEPOINT', vidiq: { source: 'vidIQ_MCP_read_only',
      game: 'NARAKA: BLADEPOINT', query: 'NARAKA BLADEPOINT guide gameplay', observedAt: '2026-10-23T16:00:00Z',
      estimatedSearchMetrics: true, rows: [
        { keyword: 'NARAKA BLADEPOINT guide', volumeScore: 40,
          sourceSupport: 'candidate_phrase_overlap', sourceOwnerTokenOverlap: true,
          supportSources: ['owner_primary_keyword'] },
        { keyword: 'unverified patch winner', volumeScore: 90, sourceSupport: 'unverified_phrase',
          sourceOwnerTokenOverlap: false, supportSources: [] }
      ] } },
    fetchImpl: async (_url, options) => {
      const prompt = JSON.parse(options.body).messages[1].content;
      payload = JSON.parse(prompt.slice(prompt.lastIndexOf('DATA: ') + 6));
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) };
    }
  });
  assert.deepEqual(payload.marketEvidence.vidiqResearch.rows.map((row) => row.keyword), ['NARAKA BLADEPOINT guide']);
  assert.deepEqual(Object.keys(payload.marketEvidence.vidiqResearch.rows[0]).sort(),
    ['keyword', 'sourceOwnerTokenOverlap', 'sourceSupport', 'supportSources', 'vidiqPriorityOrder']);
  assert.equal(payload.marketEvidence.vidiqResearch.rows[0].vidiqPriorityOrder, 1);
  assert.doesNotMatch(JSON.stringify(payload.marketEvidence.vidiqResearch), /volumeScore|competitionScore|estimatedMonthlySearch|searchDemandGrowthPct|40/);
  assert.doesNotMatch(JSON.stringify(payload), /unverified patch winner/);
});

test('SEO prompt context is compact while duplicate checks still use the full catalog', async () => {
  const baseline = validatePackage(generated, source, context);
  const peers = Array.from({ length: 30 }, (_value, index) => ({
    videoId: 'channel-video-' + index, title: 'Distinct channel upload ' + index,
    description: 'A distinct channel description for video ' + index + '.'
  }));
  peers[29] = { videoId: 'older-duplicate', title: baseline.titles.hybrid[0],
    description: baseline.description };
  let requestPayload;
  const result = await generatePackage(source, context, {
    apiKey: 'unit-test-key', model: 'compact-prompt-test', metadataPeers: peers,
    fetchImpl: async (_url, options) => {
      const prompt = JSON.parse(options.body).messages[1].content;
      requestPayload = JSON.parse(prompt.slice(prompt.lastIndexOf('DATA: ') + 6));
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) };
    }
  });

  assert.equal(requestPayload.existingChannelVideos.length, 24);
  assert.ok(requestPayload.existingChannelVideos.every((item) => item.descriptionOpening.length <= 120));
  assert.ok(result.metadataConflicts.some((conflict) => conflict.kind === 'title'));
  assert.ok(result.metadataConflicts.some((conflict) => conflict.kind === 'description'));
});

test('missing footage evidence creates review flags and no invented timestamps', () => {
  const pkg = validatePackage({ ...generated, clipHooks: [] }, source, normalizeContext({}, 190));
  assert.deepEqual(pkg.chapters, []);
  assert.deepEqual(pkg.shorts, []);
  assert.ok(pkg.description.includes('[Add verified chapters after reviewing footage]'));
  assert.ok(pkg.missingEvidence.length >= 2);
  assert.throws(() => normalizeContext({ markers: [
    { kind: 'clip', startSeconds: 180, endSeconds: 250 }
  ] }, 190), /outside the video duration/);
});

test('reuses only valid chapters from an existing description', () => {
  const description = '00:00 - Intro\n00:42 - First round\n01:33 - Final fight';
  assert.equal(descriptionChapters(description, 190).length, 3);
  assert.deepEqual(descriptionChapters(description, 96), []);
});

test('sends factual input to a configured model and validates the response', async () => {
  let request;
  const pkg = await generatePackage(source, context, {
    apiKey: 'unit-test-key', model: 'test-model',
    fetchImpl: async (url, options) => {
      request = { url: url.toString(), options };
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) };
    }
  });
  assert.equal(request.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(pkg.titles.search.length, 3);
  assert.equal(pkg.shorts.length, 2);
  await generatePackage(source, context, {
    apiKey: 'unit-test-key', model: 'gemini-3.6-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    fetchImpl: async (url) => {
      assert.equal(url.toString(), 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) };
    }
  });
  assert.throws(() => validatePackage({ ...generated,
    titles: { ...generated.titles, search: ['Unrelated title', ...generated.titles.search.slice(1)] }
  }, source, context), /start with the primary keyword/);
});

test('uses the Gemini fallback model only after a primary HTTP 503', async () => {
  const models = [];
  const pkg = await generatePackage(source, context, {
    apiKey: 'unit-test-key', model: 'gemini-3.6-flash', fallbackModel: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    circuitBreaker: createModelCircuitBreaker(),
    fetchImpl: async (_url, options) => {
      models.push(JSON.parse(options.body).model);
      return models.length === 1 ? { ok: false, status: 503 } :
        { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) };
    }
  });
  assert.deepEqual(models, ['gemini-3.6-flash', 'gemini-3.5-flash-lite']);
  assert.equal(pkg.titles.search.length, 3);
});

test('uses the native Gemini route if both compatible models return HTTP 503', async () => {
  const requests = [];
  const pkg = await generatePackage(source, context, {
    apiKey: 'unit-test-key', model: 'gemini-3.6-flash', fallbackModel: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    circuitBreaker: createModelCircuitBreaker(),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      return requests.length < 3 ? { ok: false, status: 503 } : {
        ok: true, json: async () => ({ candidates: [{ content: { parts: [
          { thought: true, text: 'Do not parse this as JSON' }, { text: JSON.stringify(generated) }
        ] } }] })
      };
    }
  });
  assert.equal(requests.length, 3);
  assert.equal(requests[2].url,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.equal(requests[2].options.headers['x-goog-api-key'], 'unit-test-key');
  assert.equal(JSON.parse(requests[2].options.body).generationConfig.responseMimeType, 'application/json');
  assert.equal(pkg.titles.search.length, 3);
});

test('recovers on a second native model after transient Gemini 503s', async () => {
  const requests = [];
  const delays = [];
  const pkg = await generatePackage(source, context, {
    apiKey: 'unit-test-key', model: 'gemini-3.6-flash', fallbackModel: 'gemini-3.5-flash-lite',
    secondaryNativeModel: 'gemini-3.1-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    circuitBreaker: createModelCircuitBreaker(), random: () => 0.5,
    sleep: async (ms) => { delays.push(ms); },
    fetchImpl: async (url) => {
      requests.push(String(url));
      return requests.length < 6 ? { ok: false, status: 503 } : {
        ok: true, json: async () => ({ candidates: [{ content: { parts: [
          { text: JSON.stringify(generated) }
        ] } }] })
      };
    }
  });
  assert.deepEqual(requests.slice(3), Array(3).fill(
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent'));
  assert.deepEqual(delays, [1500, 5500, 15500]);
  assert.equal(pkg.titles.search.length, 3);
});

test('uses the current stable Gemini model after older models return 503', async () => {
  const requests = [];
  const pkg = await generatePackage(source, context, {
    apiKey: 'unit-test-key', model: 'gemini-3.6-flash', fallbackModel: 'gemini-3.5-flash-lite',
    secondaryNativeModel: 'gemini-3.1-flash-lite', finalNativeModel: 'gemini-3.8-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    circuitBreaker: createModelCircuitBreaker(),
    sleep: async () => {},
    fetchImpl: async (url) => {
      requests.push(String(url));
      return requests.length < 7 ? { ok: false, status: 503 } : {
        ok: true, json: async () => ({ candidates: [{ content: { parts: [
          { text: JSON.stringify(generated) }
        ] } }] })
      };
    }
  });
  assert.equal(requests[6],
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
  assert.equal(pkg.titles.search.length, 3);
});

test('parses Retry-After seconds and dates, with a 60 second request default', () => {
  const response = (value) => ({ headers: { get: () => value } });
  assert.deepEqual(retryAfterDetails(response('42')), { retryAfterPresent: true, retryAfterMs: 42000 });
  assert.deepEqual(retryAfterDetails(response('Mon, 28 Sep 2026 16:02:00 GMT'),
    () => Date.parse('Mon, 28 Sep 2026 16:00:00 GMT')),
  { retryAfterPresent: true, retryAfterMs: 120000 });
  assert.deepEqual(retryAfterDetails(response(null)), { retryAfterPresent: false, retryAfterMs: 60000 });
});

test('exposes provider 429 Retry-After and machine-readable quota code', async () => {
  const delays = [];
  let requests = 0;
  await assert.rejects(generatePackage(source, context, {
    apiKey: 'unit-test-key', model: 'rate-test', circuitBreaker: createModelCircuitBreaker(),
    sleep: async (ms) => { delays.push(ms); },
    fetchImpl: async () => { requests += 1; return { ok: false, status: 429,
      headers: { get: (header) => header === 'retry-after' ? '25' : null },
      json: async () => ({ error: { code: 'rate_limit_exceeded' } }) }; }
  }), (error) => error.status === 429 && error.retryAfterPresent &&
    error.retryAfterMs === 25000 && error.code === 'rate_limit_exceeded');
  assert.equal(requests, 2);
  assert.deepEqual(delays, [25000]);
});

test('429 without a header retries once after 60 seconds; long headers defer to the queue', async () => {
  const delays = [];
  let requests = 0;
  const options = { apiKey: 'unit-test-key', model: 'rate-default-test',
    circuitBreaker: createModelCircuitBreaker(), sleep: async (ms) => { delays.push(ms); },
    fetchImpl: async () => ++requests === 1 ? { ok: false, status: 429,
      headers: { get: () => null } } : { ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) } };
  const pkg = await generatePackage(source, context, options);
  assert.equal(pkg.primaryKeyword, keyword);
  assert.equal(requests, 2);
  assert.deepEqual(delays, [60000]);
  requests = 0;
  await assert.rejects(generatePackage(source, context, {
    ...options, fetchImpl: async () => {
      requests += 1;
      return { ok: false, status: 429, headers: { get: () => '120' }, json: async () => null };
    }
  }), (error) => error.retryAfterMs === 120000 && error.retryAfterPresent);
  assert.equal(requests, 1);
  assert.deepEqual(delays, [60000]);
});

test('opens a model circuit after three 503s and closes it after 30 minutes', async () => {
  let now = Date.now();
  let requests = 0;
  const circuitBreaker = createModelCircuitBreaker({ now: () => now });
  const options = {
    apiKey: 'unit-test-key', model: 'isolated-test', circuitBreaker,
    fetchImpl: async () => { requests += 1; return { ok: false, status: 503 }; }
  };
  for (let index = 0; index < 4; index += 1) {
    await assert.rejects(generatePackage(source, context, options), (error) => error.status === 503);
  }
  assert.equal(requests, 3);
  now += 30 * 60 * 1000 + 1;
  await assert.rejects(generatePackage(source, context, options), /HTTP 503/);
  assert.equal(requests, 4);
});

test('model circuits honor provider rate limits and clear permanent credential blocks only after success', () => {
  let now = 1_000_000;
  const circuitBreaker = createModelCircuitBreaker({ now: () => now });
  circuitBreaker.record('quota-model', 429, { retryAfterMs: 120_000 });
  assert.equal(circuitBreaker.remaining('quota-model'), 120_000);
  now += 120_001;
  assert.equal(circuitBreaker.remaining('quota-model'), 0);
  circuitBreaker.record('bad-key-model', 400, { permanent: true });
  assert.equal(circuitBreaker.isPermanent('bad-key-model'), true);
  assert.equal(circuitBreaker.remaining('bad-key-model'), Number.POSITIVE_INFINITY);
  circuitBreaker.record('bad-key-model', 200);
  assert.equal(circuitBreaker.isPermanent('bad-key-model'), false);
  assert.equal(circuitBreaker.remaining('bad-key-model'), 0);
});

test('uses SEO_AI_TIMEOUT_MS for model request signals', async () => {
  const originalTimeout = AbortSignal.timeout;
  const durations = [];
  AbortSignal.timeout = (ms) => { durations.push(ms); return originalTimeout(ms); };
  try {
    await generatePackage(source, context, { apiKey: 'unit-test-key', model: 'timeout-test',
      timeoutMs: '180000', circuitBreaker: createModelCircuitBreaker(),
      fetchImpl: async () => ({ ok: true,
        json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) }) });
    assert.deepEqual(durations, [180000]);
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
});

test('worker uses Retry-After on 429 and pauses 60 minutes when absent', async () => {
  const originalFetch = global.fetch;
  try {
    for (const header of ['45', null]) {
      let state = { channelId: 'channel-1', recentAt: new Date().toISOString(),
        completed: true, viewPriorityScanVersion: 1, enabled: true };
      const fakeStore = {
        getSeoSyncState: async () => state,
        saveSeoSyncState: async (next) => { state = next; },
        seoCounts: async () => ({ attemptedToday: 0 }),
        claimSeoVideo: async () => ({ videoId: 'rate-video', claimToken: 'claim', source, context: {}, attempts: 1 }),
        finishSeoVideo: async () => {}
      };
      const youtube = { isConnected: async () => true,
        ownedChannel: async () => ({ id: 'channel-1', title: 'Owner' }) };
      global.fetch = async () => ({ ok: false, status: 429,
        headers: { get: (name) => name === 'retry-after' ? header : null },
        json: async () => ({ error: { code: 'rate_limit_exceeded' } }) });
      const worker = createSeoWorker({ store: fakeStore, youtube,
        env: { SEO_AI_API_KEY: 'test-key', SEO_AI_MODEL: 'rate-worker' },
        sleep: async () => {}, logger: { error() {} } });
      await worker.run();
      const pause = Date.parse(state.providerBlockedUntil) - Date.now();
      assert.ok(Math.abs(pause - (header ? 45000 : 60 * 60 * 1000)) < 2000);
      assert.equal(state.consecutive503s, 0);
    }
  } finally {
    global.fetch = originalFetch;
  }
});

test('SEO worker automatically measures mature published 15-minute highlights', async () => {
  const draft = {
    id: 'quality-highlight', sourceType: 'twitch_highlight_batch',
    youtubeVideoId: 'abcdefghijk', publicationStatus: 'published', status: 'completed',
    targetHighlightDurationSeconds: 900, duration: 900,
    publishedAt: '2026-09-01T12:00:00.000Z'
  };
  const today = new Date().toISOString().slice(0, 10);
  let state = { channelId: 'channel-1', recentAt: new Date().toISOString(), completed: true,
    viewPriorityScanVersion: 1, enabled: true };
  let reportCalls = 0;
  const store = {
    async getSeoSyncState() { return state; },
    async saveSeoSyncState(next) { state = next; },
    async listDrafts() { return [draft]; },
    async updateDraft(id, patch) { assert.equal(id, draft.id); Object.assign(draft, patch); return draft; }
  };
  const youtube = {
    async isConnected() { return true; },
    async ownedChannel() { return { id: 'channel-1', title: 'Owner' }; },
    async hasAnalyticsReadAccess() { return true; },
    async videoQualityReports(id, startDate, endDate) {
      reportCalls += 1;
      assert.equal(id, draft.youtubeVideoId);
      assert.equal(startDate, '2026-09-02');
      assert.equal(endDate, '2026-09-08');
      return { summaryRows: [['150', '900', '360', '40']],
        retentionRows: Array.from({ length: 21 }, (_, index) => [index / 20, 0.6]),
        engagementRows: [['VIDEO_ON_DEMAND', '120', '150', '900']] };
    }
  };
  const worker = createSeoWorker({ store, youtube, env: {}, logger: { info() {}, warn() {} } });

  await worker.run();

  assert.equal(reportCalls, 1);
  assert.equal(draft.youtubeQualityAssessment.status, 'warming_up');
  assert.equal(draft.youtubeQualityAssessment.engagementByContentType[0].engagedViews, 120);
  assert.equal(draft.youtubeQualityAssessment.windowDays, 7);
  assert.equal(state.youtubeQualityAnalyticsRunDate, today);
});

test('SEO worker probes a previously disabled Analytics API once after process startup', async () => {
  const disabledError = 'YouTube Analytics API has not been used in project 878027589263 before or it is disabled.';
  let state = {
    channelId: 'channel-1', channelTitle: 'Owner', recentAt: new Date().toISOString(),
    completed: true, viewPriorityScanVersion: 1, enabled: true,
    youtubeSearchAnalyticsLastError: 'abcdefghijk: ' + disabledError,
    youtubeSearchAnalyticsRetryAfter: new Date(Date.now() + 60 * 60 * 1000).toISOString()
  };
  let analyticsCalls = 0;
  const store = {
    async getSeoSyncState() { return state; },
    async saveSeoSyncState(next) { state = next; },
    async countPublicSeoVideos() { return 1; },
    async listYoutubeSearchCandidates() { return [{ videoId: 'abcdefghijk' }]; },
    async saveYoutubeSearchSnapshots() {}
  };
  const youtube = {
    async isConnected() { return true; },
    async ownedChannel() { return { id: 'channel-1', title: 'Owner' }; },
    async hasAnalyticsReadAccess() { return true; },
    async googleSearchTraffic() { analyticsCalls += 1; throw new Error(disabledError); }
  };
  const worker = createSeoWorker({ store, youtube, env: {}, logger: { info() {}, warn() {}, error() {} } });

  await worker.run();
  assert.equal(analyticsCalls, 2);
  assert.equal(state.youtubeSearchAnalyticsRunDate, null);
  assert.equal(Date.parse(state.youtubeSearchAnalyticsRetryAfter) > Date.now(), true);

  await worker.run();
  assert.equal(analyticsCalls, 2);
});

test('worker grows consecutive 503 pauses to 120 minutes', async () => {
  let state = { channelId: 'channel-1', recentAt: new Date().toISOString(),
    completed: true, viewPriorityScanVersion: 1, enabled: true };
  const store = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async (next) => { state = next; },
    seoCounts: async () => ({ attemptedToday: 0 }),
    claimSeoVideo: async () => ({ videoId: 'overload-video', claimToken: 'claim', source, context: {}, attempts: 1 }),
    finishSeoVideo: async () => {}
  };
  const youtube = { isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner' }) };
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 503 });
  try {
    const worker = createSeoWorker({ store, youtube,
      env: { SEO_AI_API_KEY: 'test-key', SEO_AI_MODEL: 'overload-worker' }, logger: { error() {} } });
    for (const [index, expectedMinutes] of [30, 60, 120, 120].entries()) {
      state.providerBlockedUntil = null;
      await worker.run();
      assert.equal(state.consecutive503s, index + 1);
      assert.ok(Math.abs(Date.parse(state.providerBlockedUntil) - Date.now() - expectedMinutes * 60000) < 2000);
    }
  } finally {
    global.fetch = originalFetch;
  }
});

test('worker checks generated metadata against the public channel catalog before publishing', async () => {
  let storedPackage = null;
  let metadataLookup = null;
  let claims = 0;
  const publicSource = { ...source, privacyStatus: 'public' };
  const existingPackage = validatePackage(generated, publicSource, context);
  const store = {
    getSeoSyncState: async () => ({ channelId: 'channel-1', recentAt: new Date().toISOString(),
      completed: true, viewPriorityScanVersion: 1, enabled: true }),
    seoCounts: async () => ({ attemptedToday: 0 }),
    listPublicSeoMetadata: async (channelId, limit) => {
      metadataLookup = { channelId, limit };
      return [{ videoId: 'older-video', title: existingPackage.titles.hybrid[0],
        description: existingPackage.description }];
    },
    countPublicSeoVideos: async (channelId) => {
      assert.equal(channelId, 'channel-1');
      return 1;
    },
    claimSeoVideo: async () => claims++ === 0
      ? { videoId: 'candidate-video', claimToken: 'claim', source: publicSource, context, attempts: 1 } : null,
    finishSeoVideo: async (_id, _token, pkg) => { storedPackage = pkg; }
  };
  const youtube = { isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner' }) };
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) });
  try {
    const worker = createSeoWorker({ store, youtube,
      env: { SEO_AI_API_KEY: 'test-key', SEO_AI_MODEL: 'metadata-duplicate-worker' },
      logger: { info() {}, error() {}, warn() {} } });
    await worker.run();
    assert.deepEqual(metadataLookup, { channelId: 'channel-1', limit: 5000 });
    assert.deepEqual(storedPackage.metadataConflicts.map((item) => item.kind), ['title', 'description']);
  } finally {
    global.fetch = originalFetch;
  }
});

test('worker requires a complete public catalog before automatic edits', async () => {
  let storedPackage;
  let claims = 0;
  const publicSource = { ...source, privacyStatus: 'public' };
  const store = {
    getSeoSyncState: async () => ({ channelId: 'channel-1', recentAt: new Date().toISOString(),
      completed: true, viewPriorityScanVersion: 1, enabled: true }),
    seoCounts: async () => ({ attemptedToday: 0 }),
    listPublicSeoMetadata: async () => [{ videoId: 'older-video', title: 'Apex Legends old match',
      description: 'Older public match notes with enough distinct words for metadata comparison.' }],
    countPublicSeoVideos: async () => 2,
    claimSeoVideo: async () => claims++ === 0
      ? { videoId: 'candidate-video', claimToken: 'claim', source: publicSource, context, attempts: 1 } : null,
    finishSeoVideo: async (_id, _token, pkg) => { storedPackage = pkg; }
  };
  const youtube = { isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner' }) };
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) });
  try {
    const worker = createSeoWorker({ store, youtube,
      env: { SEO_AI_API_KEY: 'test-key', SEO_AI_MODEL: 'incomplete-catalog-worker' },
      logger: { info() {}, error() {}, warn() {} } });
    await worker.run();
    assert.equal(storedPackage.metadataCatalogComplete, false);
    assert.ok(storedPackage.missingEvidence.some((warning) => /catalog is incomplete/i.test(warning)));
  } finally {
    global.fetch = originalFetch;
  }
});

test('worker can process more than five jobs in one run with default budget 200', async () => {
  let claimed = 0;
  let finished = 0;
  const store = {
    getSeoSyncState: async () => ({ channelId: 'channel-1', recentAt: new Date().toISOString(),
      completed: true, viewPriorityScanVersion: 1, enabled: true }),
    seoCounts: async () => ({ attemptedToday: 0 }),
    claimSeoVideo: async () => claimed++ < 6
      ? { videoId: `video-${claimed}`, claimToken: 'claim', source, context: {}, attempts: 1 } : null,
    finishSeoVideo: async () => { finished += 1; }
  };
  const youtube = { isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner' }) };
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) });
  try {
    const worker = createSeoWorker({ store, youtube,
      env: { SEO_AI_API_KEY: 'test-key', SEO_AI_MODEL: 'batch-worker', SEO_AI_MIN_INTERVAL_MS: '0' }, logger: { info() {}, error() {} } });
    assert.equal((await worker.status()).dailyLimit, 200);
    await worker.run();
    assert.equal(finished, 6);
  } finally {
    global.fetch = originalFetch;
  }
});

test('worker paces each Gemini package request at the configured interval', async () => {
  let state = { channelId: 'channel-1', recentAt: new Date().toISOString(),
    completed: true, viewPriorityScanVersion: 1, enabled: true };
  let claims = 0;
  let finished = 0;
  const pauses = [];
  const fakeStore = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async (next) => { state = next; },
    seoCounts: async () => ({ attemptedToday: 0 }),
    claimSeoVideo: async () => claims++ < 2
      ? { videoId: 'paced-' + claims, claimToken: 'claim-' + claims, source, context: {}, attempts: 1 }
      : null,
    finishSeoVideo: async () => { finished += 1; }
  };
  const youtube = { isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner' }) };
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) });
  try {
    const worker = createSeoWorker({ store: fakeStore, youtube,
      env: { SEO_AI_API_KEY: 'test-key', SEO_AI_MODEL: 'paced-worker',
        SEO_DAILY_LIMIT: '2', SEO_AI_MIN_INTERVAL_MS: '5000' },
      sleep: async (ms) => pauses.push(ms),
      logger: { info() {}, error() {}, warn() {} } });
    await worker.run();
    assert.equal(finished, 2);
    assert.equal(pauses.length, 1);
    assert.ok(pauses[0] >= 4500 && pauses[0] <= 5000);
    assert.equal((await worker.status()).aiRequestIntervalMs, 5000);
  } finally {
    global.fetch = originalFetch;
  }
});

test('catalog scan pages through the uploads playlist and preserves a resume cursor', async () => {
  let state = { cursor: null, completed: false, enabled: true };
  const stored = new Map();
  const pages = [];
  const fakeStore = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async (value) => { state = value; },
    upsertSeoVideo: async (id, video) => { stored.set(id, video); },
    seoCounts: async () => ({ attemptedToday: 0 })
  };
  const fakeYoutube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner', uploads: 'uploads-1' }),
    uploadsPage: async (_playlistId, cursor) => {
      pages.push(cursor || 'recent');
      return cursor ? { ids: ['b'], nextPageToken: null } : { ids: ['a'], nextPageToken: 'older' };
    },
    videoMetadata: async (ids) => ids.map((id) => ({
      id, snippet: { title: id, description: '', channelId: 'channel-1' }
    }))
  };
  const worker = createSeoWorker({ store: fakeStore, youtube: fakeYoutube, env: {} });
  await worker.run();
  assert.deepEqual(pages, ['recent', 'older']);
  assert.deepEqual([...stored.keys()], ['a', 'b']);
  assert.equal(state.completed, true);
  await worker.run();
  assert.deepEqual(pages, ['recent', 'older']);
});

test('rescans the completed catalog once to populate low-view priority counts', async () => {
  let state = { channelId: 'channel-1', cursor: null, completed: true, enabled: true,
    recentAt: new Date().toISOString() };
  const stored = new Map();
  const pages = [];
  const fakeStore = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async (next) => { state = next; },
    upsertSeoVideo: async (id, video) => { stored.set(id, video); },
    seoCounts: async () => ({ attemptedToday: 0 })
  };
  const fakeYoutube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner', uploads: 'uploads-1' }),
    uploadsPage: async (_playlistId, cursor) => {
      pages.push(cursor || 'recent');
      return cursor ? { ids: ['older-video1'], nextPageToken: null }
        : { ids: ['recent-video1'], nextPageToken: 'older' };
    },
    videoMetadata: async (ids) => ids.map((id) => ({
      id, snippet: { title: id, description: '', channelId: 'channel-1' },
      statistics: { viewCount: id === 'older-video1' ? '3' : '27' },
      status: { privacyStatus: 'public' }
    }))
  };
  const worker = createSeoWorker({ store: fakeStore, youtube: fakeYoutube, env: {} });

  await worker.run();

  assert.deepEqual(pages, ['recent', 'older']);
  assert.equal(stored.get('older-video1').viewCount, '3');
  assert.equal(stored.get('recent-video1').viewCount, '27');
  assert.equal(state.completed, true);
  assert.equal(state.viewPriorityScanVersion, 1);
  await worker.run();
  assert.deepEqual(pages, ['recent', 'older']);
});

test('generates for catalog videos whose stored context is empty JSON', async () => {
  let claimed = false;
  let finished;
  let requested = false;
  const fakeStore = {
    getSeoSyncState: async () => ({ channelId: 'channel-1', recentAt: new Date().toISOString(),
      completed: true, viewPriorityScanVersion: 1, enabled: true }),
    seoCounts: async () => ({ attemptedToday: 0 }),
    claimSeoVideo: async () => {
      if (claimed) return null;
      claimed = true;
      return { videoId: 'video-1', claimToken: 'claim-1', source, context: {}, attempts: 1 };
    },
    finishSeoVideo: async (_videoId, _token, pkg, error) => { finished = { pkg, error }; }
  };
  const fakeYoutube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner', uploads: 'uploads-1' })
  };
  const originalFetch = global.fetch;
  global.fetch = async () => {
    requested = true;
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(generated) } }] }) };
  };
  try {
    const worker = createSeoWorker({ store: fakeStore, youtube: fakeYoutube,
      env: { SEO_AI_API_KEY: 'test-key', SEO_AI_MODEL: 'test-model', SEO_DAILY_LIMIT: '1' } });
    await worker.run();
  } finally {
    global.fetch = originalFetch;
  }
  assert.equal(requested, true);
  assert.equal(finished.error, null);
  assert.ok(finished.pkg.missingEvidence.length > 0);
});

test('pauses provider requests on insufficient balance without failing the video', async () => {
  let state = { channelId: 'channel-1', recentAt: new Date().toISOString(),
    completed: true, viewPriorityScanVersion: 1, enabled: true };
  let claims = 0;
  let requests = 0;
  let finishError;
  const fakeStore = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async (next) => { state = next; },
    seoCounts: async () => ({ attemptedToday: 0 }),
    claimSeoVideo: async () => {
      claims += 1;
      return { videoId: 'video-1', claimToken: 'claim-1', source, context: {}, attempts: 3 };
    },
    finishSeoVideo: async (_videoId, _token, _pkg, error) => { finishError = error; }
  };
  const fakeYoutube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner', uploads: 'uploads-1' })
  };
  const originalFetch = global.fetch;
  global.fetch = async () => { requests += 1; return { ok: false, status: 402 }; };
  try {
    const worker = createSeoWorker({ store: fakeStore, youtube: fakeYoutube,
      env: { SEO_AI_API_KEY: 'test-key', SEO_AI_MODEL: 'test-model' },
      logger: { error() {} } });
    await worker.run();
    assert.equal(finishError.retry, true);
    assert.match(finishError.message, /HTTP 402/);
    assert.ok(Date.parse(state.providerBlockedUntil) > Date.now());
    assert.match(state.providerError, /insufficient/);
    await worker.run();
    assert.equal(claims, 1);
    assert.equal(requests, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('keeps a video retryable and pauses the queue after a transient Gemini 503', async () => {
  let state = { channelId: 'channel-1', recentAt: new Date().toISOString(),
    completed: true, viewPriorityScanVersion: 1, enabled: true };
  let claims = 0;
  let requests = 0;
  let finishError;
  const fakeStore = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async (next) => { state = next; },
    seoCounts: async () => ({ attemptedToday: 0 }),
    claimSeoVideo: async () => {
      claims += 1;
      return { videoId: 'video-1', claimToken: 'claim-1', source, context: {}, attempts: 3 };
    },
    finishSeoVideo: async (_videoId, _token, _pkg, error) => { finishError = error; }
  };
  const fakeYoutube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner', uploads: 'uploads-1' })
  };
  const originalFetch = global.fetch;
  global.fetch = async () => { requests += 1; return { ok: false, status: 503 }; };
  try {
    const worker = createSeoWorker({ store: fakeStore, youtube: fakeYoutube,
      env: { SEO_AI_API_KEY: 'test-key', SEO_AI_MODEL: 'gemini-3.6-flash',
        SEO_AI_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai' },
      sleep: async () => {},
      logger: { error() {} } });
    await worker.run();
    assert.equal(finishError.retry, true);
    assert.match(finishError.message, /HTTP 503/);
    assert.ok(Date.parse(state.providerBlockedUntil) > Date.now());
    assert.match(state.providerError, /HTTP 503/);
    await worker.run();
    assert.equal(claims, 1);
    assert.equal(requests, 7);
  } finally {
    global.fetch = originalFetch;
  }
});

test('a new fallback gets one probe during cooldown, then respects the pause', async () => {
  let state = { channelId: 'channel-1', recentAt: new Date().toISOString(),
    completed: true, viewPriorityScanVersion: 1, enabled: true,
    providerBlockedUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    providerProbeTag: 'final:gemini-3.1-flash-lite' };
  let claims = 0;
  const fakeStore = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async (next) => { state = next; },
    seoCounts: async () => ({ attemptedToday: 0 }),
    claimSeoVideo: async () => {
      claims += 1;
      return { videoId: 'video-1', claimToken: 'claim-1', source, context: {}, attempts: 3 };
    },
    finishSeoVideo: async () => {}
  };
  const fakeYoutube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner', uploads: 'uploads-1' })
  };
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 503 });
  try {
    const worker = createSeoWorker({ store: fakeStore, youtube: fakeYoutube,
      env: { SEO_AI_API_KEY: 'test-key', SEO_AI_MODEL: 'gemini-3.6-flash',
        SEO_AI_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai' },
      sleep: async () => {}, logger: { error() {} } });
    await worker.run();
    assert.equal(state.providerProbeTag, 'final:gemini-3.8-flash');
    assert.equal(claims, 1);
    await worker.run();
    assert.equal(claims, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('independent analysis backfill preserves existing packages and stages only successful evidence', async () => {
  const candidates = Array.from({ length: 8 }, (_value, index) => ({
    videoId: 'public-' + index, source: { ...source, channelId: 'channel-1', privacyStatus: 'public' },
    context: { takeaways: '' }, generatedAt: '2026-10-01T00:00:00Z'
  }));
  const staged = [], saved = [];
  let requestedLimit = 0;
  const store = {
    getSeoSyncState: async () => ({ channelId: 'channel-1', recentAt: new Date().toISOString(),
      completed: true, viewPriorityScanVersion: 1, enabled: true }),
    seoCounts: async () => ({ attemptedToday: 0 }),
    listSeoNeedsAnalysis: async (limit) => { requestedLimit = limit; return candidates; },
    getVideoAnalysis: async () => null,
    saveVideoAnalysis: async (id) => { saved.push(id); },
    markVideoAnalysisFailure: async () => {},
    stageSeoEvidenceRefresh: async (candidate) => { staged.push(candidate.videoId); return true; },
    updateSeoContext: async () => assert.fail('Existing package must not be erased'),
    claimSeoVideo: async () => null
  };
  const youtube = { isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner' }) };
  const worker = createSeoWorker({ store, youtube, env: {
    SEO_AI_API_KEY: 'test-key', SEO_AI_MODEL: 'batch-analysis',
    ENABLE_VIDEO_ANALYSIS: 'true', VIDEO_ANALYSIS_API_KEY: 'test-video-key',
    SEO_ANALYSIS_BATCH_SIZE: '5', SEO_AI_MIN_INTERVAL_MS: '0'
  }, analyze: async (url) => {
    if (url.endsWith('public-1')) throw Object.assign(new Error('Video unavailable'), { status: 404 });
    return { model: 'test-model', summary: 'Verified footage' };
  }, logger: { info() {}, warn() {}, error() {} } });
  await worker.run();
  assert.equal(requestedLimit, 2);
  assert.deepEqual(saved, ['public-0']);
  assert.deepEqual(staged, ['public-0']);
});

test('five-year queue simulation drains the active backlog and requeues only legacy tag failures once', async () => {
  const days = 365 * 5;
  let currentDay = 0;
  let tagRecoveryDone = false;
  let recoveryCalls = 0;
  let requeuedTotal = 0;
  const rows = [];
  const makeRow = (index, status, error = null, attempts = 0) => ({
    videoId: 'video-' + index,
    source: { ...source, title: 'NARAKA BLADEPOINT match ' + index, privacyStatus: 'public' },
    context,
    status, error, attempts, nextAttemptDay: status === 'retry' ? 1 : 0,
    claimedDay: status === 'generating' ? -1 : null,
    lastAttemptDay: null, claimToken: null, package: null
  });
  for (let index = 0; index < 2405; index += 1) rows.push(makeRow(index, 'queued'));
  for (let index = 0; index < 32; index += 1) rows.push(makeRow(2405 + index, 'retry', 'temporary provider issue', 1));
  rows.push(makeRow(2437, 'generating'));
  for (let index = 0; index < 130; index += 1) rows.push(makeRow(2438 + index, 'needs_review'));
  rows.push(makeRow(2568, 'failed', 'Expected 10–15 tags', 3));
  rows.push(makeRow(2569, 'failed', 'Tags exceed the recommended combined length', 3));
  rows.push(makeRow(2570, 'failed', 'Tags must include the exact primary keyword', 3));
  rows.push(makeRow(2571, 'failed', 'Invalid JSON output', 3));
  for (const [index, privacyStatus] of [[2572, 'private'], [2573, 'unlisted']]) {
    const row = makeRow(index, 'failed', 'Tags exceed the recommended combined length', 3);
    row.source = { ...row.source, privacyStatus };
    rows.push(row);
  }

  let sync = { channelId: 'channel-1', recentAt: '2099-01-01T00:00:00.000Z',
    completed: true, viewPriorityScanVersion: 1, enabled: true };
  const store = {
    getSeoSyncState: async () => sync,
    saveSeoSyncState: async (next) => { sync = next; },
    requeueLegacySeoTagFailures: async () => {
      recoveryCalls += 1;
      if (tagRecoveryDone) return 0;
      tagRecoveryDone = true;
      let count = 0;
      for (const row of rows) {
        if (row.status === 'failed' && row.source.privacyStatus === 'public' &&
            (/^Expected 10.*15.*tag/i.test(row.error || '') ||
             /^Tags exceed the recommended combined length/i.test(row.error || '') ||
             /^Tags must include the exact primary keyword/i.test(row.error || ''))) {
          row.status = 'queued';
          row.error = null;
          row.attempts = 0;
          row.package = null;
          row.nextAttemptDay = currentDay;
          count += 1;
        }
      }
      requeuedTotal += count;
      return count;
    },
    seoCounts: async () => {
      const statuses = {};
      for (const row of rows) statuses[row.status] = (statuses[row.status] || 0) + 1;
      return { statuses, attemptedToday: rows.filter((row) => row.lastAttemptDay === currentDay).length };
    },
    listPublicSeoMetadata: async (_channelId, limit) => rows
      .filter((row) => row.source.privacyStatus === 'public')
      .slice(0, limit)
      .map((row) => ({ videoId: row.videoId, title: row.source.title, description: row.source.description })),
    countPublicSeoVideos: async (_channelId) =>
      rows.filter((row) => row.source.privacyStatus === 'public').length,
    claimSeoVideo: async () => {
      const row = rows.find((candidate) => candidate.status === 'queued' ||
        candidate.status === 'retry' && candidate.nextAttemptDay <= currentDay ||
        candidate.status === 'generating' && candidate.claimedDay < currentDay);
      if (!row) return null;
      row.status = 'generating';
      row.attempts += 1;
      row.claimedDay = currentDay;
      row.lastAttemptDay = currentDay;
      row.claimToken = row.videoId + '-' + row.attempts;
      return { videoId: row.videoId, source: row.source, context: row.context,
        attempts: row.attempts, claimToken: row.claimToken };
    },
    finishSeoVideo: async (videoId, claimToken, generatedPackage, error) => {
      const row = rows.find((candidate) => candidate.videoId === videoId);
      assert.equal(row.claimToken, claimToken);
      row.claimToken = null;
      row.claimedDay = null;
      if (generatedPackage) {
        row.package = generatedPackage;
        row.status = generatedPackage.missingEvidence.length ? 'needs_review' : 'ready';
        row.error = null;
      } else {
        row.package = null;
        row.status = error.retry ? 'retry' : 'failed';
        row.error = error.message;
        if (error.retry) row.nextAttemptDay = currentDay + 1;
      }
    }
  };
  const youtube = { isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner' }) };
  const createWorker = () => createSeoWorker({
    store, youtube, env: { SEO_AI_API_KEY: 'test-key', SEO_AI_MODEL: 'two-year-simulation',
      SEO_DAILY_LIMIT: '200' }, logger: { info() {}, warn() {}, error() {} },
    generate: async (videoSource, videoContext, options) => {
      const index = Number(videoSource.title.match(/\d+$/)?.[0] || 0);
      const candidateCount = 3 + (index % 13);
      const candidates = [];
      if (index % 11 !== 0) candidates.push(keyword);
      for (let tagIndex = 0; candidates.length < candidateCount; tagIndex += 1) {
        candidates.push('NARAKA term ' + index + '-' + tagIndex);
      }
      const token = index.toString(36);
      const route = (index * 3 + 7).toString(36);
      const duel = (index * 7 + 11).toString(36);
      const finish = (index * 11 + 17).toString(36);
      const uniqueGenerated = {
        ...generated,
        titles: {
          search: [
            `${keyword}: match${token} route${route} duel${duel}`,
            `${keyword}: path${duel} counter${finish} finish${token}`,
            `${keyword}: fight${finish} reset${token} region${route}`
          ],
          curiosity: [
            `Match${token} changes after counter${route} into duel${duel}`,
            `Route${route} forces reset${finish} before a late fight`,
            `A final exchange with angle${token} and position${duel}`
          ],
          hybrid: [
            `NARAKA BLADEPOINT match${token} route${route} duel${duel} finish${finish}`,
            `NARAKA counter${route} reset${duel} after ring${finish} match${token}`,
            `NARAKA finale${finish} follows route${duel} swap${token} duel${route}`
          ]
        },
        hook: `NARAKA BLADEPOINT guide: match${token} follows route${route} into a ${duel} duel, a ${finish} reset, and a ${route} finish.`,
        paragraphs: [
          `Match${token} uses route${route} through area${duel}, where squad${finish} repositions after objective${token}.`,
          `Counter${route} creates reset${duel} before finish${finish}; frame${token} shows the recorded sequence and result.`
        ]
      };
      return validatePackage({ ...uniqueGenerated, tags: candidates }, videoSource, videoContext,
        { summary: 'Observed gameplay from this video' }, null, options.metadataPeers);
    }
  });
  let worker = createWorker();
  let drainedAfterDay = null;
  for (let day = 0; day < days; day += 1) {
    currentDay = day;
    if (day > 0 && day % 365 === 0) worker = createWorker();
    await worker.run();
    const active = rows.filter((row) => ['queued', 'retry', 'generating'].includes(row.status)).length;
    if (drainedAfterDay === null && active === 0) drainedAfterDay = day + 1;
  }

  const counts = {};
  for (const row of rows) counts[row.status] = (counts[row.status] || 0) + 1;
  assert.equal(rows.length, 2574);
  assert.equal(recoveryCalls, 5);
  assert.equal(requeuedTotal, 3);
  assert.equal(drainedAfterDay, 13);
  assert.equal(counts.ready, 2441);
  assert.equal(counts.needs_review, 130);
  assert.equal(counts.failed, 3);
  assert.equal(counts.queued || 0, 0);
  assert.equal(counts.retry || 0, 0);
  assert.equal(counts.generating || 0, 0);
  assert.ok(rows.filter((row) => !['video-2572', 'video-2573'].includes(row.videoId))
    .every((row) => row.source.privacyStatus === 'public'));
  assert.equal(rows.find((row) => row.videoId === 'video-2572').status, 'failed');
  assert.equal(rows.find((row) => row.videoId === 'video-2573').status, 'failed');
});

test('restarting a catalog backfill requeues unmatched playlist results', async () => {
  let state = { cursor: 'older-page', completed: true, viewPriorityScanVersion: 1, recentAt: '2026-10-03T00:00:00.000Z',
    enabled: true, providerBlockedUntil: '2026-10-04T00:00:00.000Z', providerError: 'quotaExceeded',
    playlistCoverageAudit: { complete: true, missingCount: 0 } };
  let resetCalls = 0;
  let saved;
  const log = [];
  const store = {
    getSeoSyncState: async () => state,
    resetSeoPlaylistResults: async () => { resetCalls += 1; return 7; },
    saveSeoSyncState: async (next) => { saved = next; state = next; }
  };
  const worker = createSeoWorker({ store, youtube: {}, env: {},
    logger: { info: (message) => log.push(message) } });

  const updated = await worker.setBackfill(false, true);

  assert.equal(resetCalls, 1);
  assert.equal(saved.cursor, null);
  assert.equal(saved.completed, false);
  assert.equal(saved.recentAt, null);
  assert.equal(saved.playlistCoverageAudit, null);
  assert.equal(saved.enabled, false);
  assert.equal(saved.providerBlockedUntil, '2026-10-04T00:00:00.000Z');
  assert.equal(saved.providerError, 'quotaExceeded');
  assert.equal(updated, saved);
  assert.deepEqual(log, ['Requeued 7 videos for automatic playlist matching']);
});


test('automatically audits completed catalog coverage and retries repairs daily', async () => {
  let state = { channelId: 'channel-1', channelTitle: 'Owner', cursor: null, completed: true, viewPriorityScanVersion: 1,
    recentAt: new Date().toISOString(), enabled: true };
  let auditCalls = 0;
  let assignmentCalls = 0;
  const store = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async (next) => { state = next; }
  };
  const youtube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner', uploads: 'uploads-1' })
  };
  const playlistAuto = {
    enabled: true,
    assignCatalogBacklog: async () => { assignmentCalls += 1; return { attempted: 0, assigned: 0 }; },
    reconcilePlaylistCoverage: async () => {
      auditCalls += 1;
      return {
        channelId: 'channel-1', channelTitle: 'Owner', checkedAt: new Date().toISOString(),
        catalogPages: 52, catalogCount: 2572, playlistCount: 18, membershipCount: 2570,
        coveredCount: 2570, publicCoverageCount: 2100, missingCount: 2,
        failedPlaylists: [], complete: true, catalogScanComplete: true, requeuedCount: 2
      };
    }
  };
  const worker = createSeoWorker({ store, youtube, playlistAuto, env: {},
    logger: { info() {}, warn() {} } });

  await worker.run();

  assert.equal(auditCalls, 1);
  assert.equal(assignmentCalls, 2);
  assert.equal(state.playlistCoverageAudit.catalogCount, 2572);
  assert.equal(state.playlistCoverageAudit.coveredCount, 2570);
  assert.equal(state.playlistCoverageAudit.missingCount, 2);
  assert.equal(state.playlistCoverageAudit.requeuedCount, 2);

  await worker.run();

  assert.equal(auditCalls, 1);
  assert.equal(assignmentCalls, 3);
});

test('default catalog scan processes twenty older uploads per run', async () => {
  let state = { cursor: 'page-1', completed: false, enabled: true,
    recentAt: new Date().toISOString() };
  const pages = [];
  const store = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async (next) => { state = next; },
    upsertSeoVideo: async () => {}
  };
  const youtube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner', uploads: 'uploads-1' }),
    uploadsPage: async (_playlistId, cursor) => {
      pages.push(cursor);
      const page = Number(cursor.split('-')[1]);
      return { ids: [], nextPageToken: page < 30 ? `page-${page + 1}` : null };
    },
    videoMetadata: async () => []
  };
  const worker = createSeoWorker({ store, youtube, env: {}, logger: { info() {} } });

  await worker.run();

  assert.equal(pages.length, 20);
  assert.equal(pages[0], 'page-1');
  assert.equal(pages.at(-1), 'page-20');
  assert.equal(state.cursor, 'page-21');
  assert.equal(state.completed, false);
});

test('catalog scan processes a bounded batch of older uploads per run', async () => {
  let state = { cursor: null, completed: false, enabled: true };
  const pages = [];
  const store = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async (next) => { state = next; },
    upsertSeoVideo: async () => {}
  };
  const youtube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Owner', uploads: 'uploads-1' }),
    uploadsPage: async (_playlistId, cursor) => {
      pages.push(cursor || 'recent');
      const sequence = ['page-1', 'page-2', 'page-3', 'page-4'];
      const current = cursor ? sequence.indexOf(cursor) : -1;
      return { ids: [], nextPageToken: sequence[current + 1] || null };
    },
    videoMetadata: async () => []
  };
  const worker = createSeoWorker({ store, youtube, env: { SEO_CATALOG_PAGES_PER_RUN: '2' } });

  await worker.run();

  assert.deepEqual(pages, ['recent', 'page-1', 'page-2']);
  assert.equal(state.cursor, 'page-3');
  assert.equal(state.completed, false);
});

test('YouTube reconnect releases public SEO authorization retries before the next low-view pass', async () => {
  let state = { youtubeSearchAnalyticsNeedsReconnect: true,
    youtubeSearchAnalyticsRetryAfter: '2026-10-18T00:00:00.000Z',
    youtubeSearchAnalyticsLastError: 'invalid_grant',
    youtubeSearchAnalyticsRunDate: '2026-10-17' };
  let releaseCalls = 0;
  const logs = [];
  const store = {
    requeueSeoAuthorizationFailures: async () => { releaseCalls += 1; return 3; },
    getSeoSyncState: async () => state,
    saveSeoSyncState: async (next) => { state = next; }
  };
  const worker = createSeoWorker({ store, youtube: {}, env: {},
    logger: { info: (message) => logs.push(message) } });

  await worker.resumeAfterYouTubeReconnect();

  assert.equal(releaseCalls, 1);
  assert.equal(state.youtubeSearchAnalyticsNeedsReconnect, false);
  assert.equal(state.youtubeSearchAnalyticsRetryAfter, null);
  assert.equal(state.youtubeSearchAnalyticsLastError, null);
  assert.equal(state.youtubeSearchAnalyticsRunDate, null);
  assert.ok(logs.some((message) => /Requeued 3 public SEO updates/.test(message)));
});

test('a lost generation claim cannot produce a success receipt or publish stale output', async () => {
  let claimed = 0, commits = 0;
  const messages = [];
  const worker = createSeoWorker({
    store: {
      getSeoSyncState: async () => ({ channelId: 'channel-1', recentAt: new Date().toISOString(),
        completed: true, viewPriorityScanVersion: 1, enabled: true }),
      saveSeoSyncState: async () => {},
      seoCounts: async () => ({ attemptedToday: 0 }),
      claimSeoVideo: async (channelId) => {
        assert.equal(channelId, 'channel-1');
        return claimed++ === 0 ? {videoId:'stale-claim', source:{...source, channelId:'channel-1'},
          context, attempts:1, claimToken:'expired'} : null;
      },
      finishSeoVideo: async () => { commits++; return false; }
    },
    youtube: { isConnected: async () => true, ownedChannel: async () => ({id:'channel-1',title:'Owner'}) },
    env: { SEO_AI_API_KEY:'test',SEO_AI_MODEL:'test',SEO_DAILY_LIMIT:'2' },
    generate: async () => ({missingEvidence:[],titles:{hybrid:['Local title']},description:'Evidence'}),
    logger: {info: (message) => messages.push(message),warn(){},error(){}}
  });
  await worker.run();
  assert.equal(commits,1);
  assert.ok(messages.some(message=>message.includes('generation discarded because the claim changed')));
  assert.ok(!messages.some(message=>message.includes('SEO package stale-claim generated')));
});


test('independent keyword signals require exact source support and credible channel recurrence',async()=>{
  const term=(phrase,score=0.8)=>({phrase,score,channelCount:3,sampleCount:4,positiveChannelCount:2});
  const marketEvidence={observedAt:'2026-10-02T12:00:00Z',metrics:{phraseSuggestionsEligible:true},
    terms:[term('final fight'),term('rare boss'),term('final',0.5),
      {...term('opening'),channelCount:1},{...term('match'),positiveChannelCount:0},term('FINAL FIGHT')]};
  let prompt;
  const pkg=await generatePackage(source,context,{apiKey:'test',model:'independent-market-test',marketEvidence,
    fetchImpl:async(_url,opts)=>{
      prompt=JSON.parse(opts.body).messages[1].content;
      return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify(generated)}}]})};
    }});
  assert.deepEqual(pkg.evidence.independentKeywordSignals.map(row=>row.phrase),['final fight','final']);
  assert.match(prompt,/recurrencePriority/);
  assert.deepEqual(validatePackage(generated,source,context,null,{...marketEvidence,metrics:{phraseSuggestionsEligible:false}}).evidence.independentKeywordSignals,[]);
});

test('outlier audit preserves quantitative provenance without competitor title or publication authority',()=>{
  const marketEvidence={observedAt:'2026-10-02T12:00:00Z',competitorInsights:{
    basis:'same_channel_selected_search_cohort',semantics:'lifetime_average_velocity_not_current_vph_or_channel_wide_outlier_score',
    eligible:4,outliers:[
      {id:'other-video',title:'unverified boss victory',relativeVelocity:5,peerCount:4,lifetimeAverageViewsPerHour:50},
      {id:'bad',relativeVelocity:100,peerCount:1,lifetimeAverageViewsPerHour:50},
      {id:'other-video',relativeVelocity:5,peerCount:4,lifetimeAverageViewsPerHour:50}
    ]}};
  const pkg=validatePackage(generated,source,context,null,marketEvidence);
  assert.deepEqual(pkg.evidence.competitorResearch.outliers,[{id:'other-video',relativeVelocity:5,peerCount:4,lifetimeAverageViewsPerHour:50}]);
  assert.equal(pkg.evidence.competitorResearch.policy,'research_only_not_publication_evidence');
  assert.equal(pkg.evidence.competitorResearch.observedAt,marketEvidence.observedAt);
  assert.doesNotMatch(JSON.stringify(pkg.evidence.competitorResearch),/unverified boss victory/);
  assert.equal(validatePackage(generated,source,context,null,{competitorInsights:{basis:'fake'}}).evidence.competitorResearch,null);
});


test('content blueprint offers only bounded owned public source ideas without claiming footage verification',()=>{
 const owned={...source,channelId:'UC8C-RJ78JgAYHcNzptz2r7w',privacyStatus:'public'};
 const pkg=validatePackage(generated,owned,context);
 assert.equal(pkg.contentBlueprint.state,'review_candidates_available');
 assert.deepEqual(pkg.contentBlueprint.ideas.map(x=>x.format),['short','short','follow_up']);
 assert.ok(pkg.contentBlueprint.ideas.every(x=>x.reviewRequired&&!x.footageVerified));
 assert.equal(pkg.contentBlueprint.automaticPublication,false);
 assert.equal(validatePackage(generated,source,context).contentBlueprint.state,'ineligible_source');
 assert.equal(validatePackage(generated,{...owned,channelId:'foreign'},context).contentBlueprint.ideas.length,0);
});
test('content blueprint rejects overlapping, invalid and non-owner clip windows',()=>{
 const owned={...source,channelId:'UC8C-RJ78JgAYHcNzptz2r7w',privacyStatus:'public'};
 const ctx={...context,markers:[
  ...context.markers,
  {kind:'clip',startSeconds:100,endSeconds:125,title:'Overlap',provenance:'owner'},
  {kind:'clip',startSeconds:10,endSeconds:12,title:'Too short',provenance:'owner'},
  {kind:'clip',startSeconds:50,endSeconds:70,title:'Foreign clip',provenance:'twitch_highlight'}
 ]};
 // Limit the legacy clip strategy to its existing three hook slots.
 const raw={...generated,clipHooks:['A','B','C']};
 const plan=validatePackage(raw,owned,ctx).contentBlueprint;
 assert.deepEqual(plan.ideas.filter(x=>x.format==='short').map(x=>x.startSeconds),[96,145]);
 assert.equal(plan.automaticPublication,false);
});
