const test = require('node:test');
const assert = require('node:assert/strict');
const { auditVideo, automaticVideoEdit, channelSuggestions, channelEdit,
  retryablePublishError, createSeoPublisher } = require('../src/seo-publish');
const SEO_AUTOPILOT_VERSION = require('../src/seo-autopilot-version');
const { createSeoWorker, addVidIQReviewGate, VIDIQ_OWNER_REVIEW_REASON } = require('../src/seo-worker');
const { descriptionChapters } = require('../src/seo-package');

function item(overrides = {}) {
  return {
    videoId: 'abcdefghijk',
    status: 'needs_review',
    generatedAt: '2026-10-02T00:00:00.000Z',
    source: {
      title: 'ARC Raiders first look', description: 'My links: https://example.com\nAffiliate disclosure: paid links',
      tags: ['ARC Raiders'], channelId: 'channel-1', privacyStatus: 'public', durationSeconds: 180
    },
    context: { takeaways: '' },
    analysis: { summary: 'Gameplay from ARC Raiders' },
    package: {
      primaryKeyword: 'ARC Raiders',
      titles: { search: ['ARC Raiders Raid Highlights'], hybrid: ['ARC Raiders Gameplay Highlights'] },
      hook: 'ARC Raiders gameplay and highlights from the stream.',
      paragraphs: ['A look at the match and reactions.'],
      tags: ['ARC Raiders', 'gaming highlights'],
      hashtags: ['#ARCRaiders'],
      description: '[Add verified chapters after reviewing footage]\nRelated video: [add URL]',
      missingEvidence: ['Three verified chapter markers are needed']
    },
    ...overrides
  };
}

test('automatic copy preserves existing links and disclosures without inserting placeholders or unverified chapters', () => {
  const edit = automaticVideoEdit(item());
  assert.equal(edit.title, 'ARC Raiders Gameplay Highlights');
  assert.match(edit.description, /https:\/\/example.com/);
  assert.match(edit.description, /Affiliate disclosure: paid links/);
  assert.doesNotMatch(edit.description, /\[add URL\]|Chapters/);
  assert.deepEqual(edit.tags, ['ARC Raiders', 'gaming highlights', '@saevond']);
  assert.ok(auditVideo(item()).some((finding) => finding.includes('keyword')));
});

test('VidIQ keyword suggestions cannot trigger an automatic metadata or thumbnail write', async () => {
  const row = item({ package: { ...item().package,
    missingEvidence: [VIDIQ_OWNER_REVIEW_REASON]
  } });
  let youtubeReads = 0;
  let metadataWrites = 0;
  let thumbnailWrites = 0;
  let recorded;
  const publisher = createSeoPublisher({
    store: {
      getSeoVideo: async () => row,
      getSeoSyncState: async () => ({ channelId: 'channel-1' }),
      markSeoAutoResult: async (_id, value) => { recorded = value; }
    },
    youtube: {
      ownedChannel: async () => ({ id: 'channel-1' }),
      assertTargetChannel: async () => {},
      getVideo: async () => { youtubeReads += 1; return {
        snippet: { ...row.source, categoryId: '20', liveBroadcastContent: 'none' },
        status: { privacyStatus: 'public' }
      }; },
      updateVideoSeo: async () => { metadataWrites += 1; },
      setThumbnail: async () => { thumbnailWrites += 1; }
    },
    logger: { info() {}, warn() {} }
  });
  const edit = () => automaticVideoEdit(row);
  assert.throws(edit, /VidIQ keyword evidence requires owner review/);
  await publisher.publishVideo(row.videoId);
  assert.equal(youtubeReads, 0, 'owner review gate must stop before reading/writing YouTube');
  assert.equal(metadataWrites, 0);
  assert.equal(thumbnailWrites, 0);
  assert.equal(recorded.state, 'skipped');
  assert.match(recorded.reason, /VidIQ keyword evidence requires owner review/);
});

test('VidIQ prompt, review gate, and stored evidence use the same ranked top-12 phrases', () => {
  const rows = Array.from({ length: 13 }, (_value, index) => ({
    keyword: `market phrase ${index}`, overallScore: 100 - index,
    sourceOwnerTokenOverlap: true, sourceSupport: 'candidate_phrase_overlap', supportSources: ['source_title']
  }));
  const generated = { ...item().package,
    titles: { search: ['ARC Raiders Market Phrase 12'], hybrid: ['ARC Raiders Market Phrase 12'] } };
  const result = addVidIQReviewGate(generated, { rows,
    sourceTitle: 'ARC Raiders first look', ownerPrimaryKeyword: 'ARC Raiders',
    observedAt: '2026-10-23T16:00:00Z', query: 'ARC Raiders gameplay' });
  assert.equal(result.missingEvidence.includes(VIDIQ_OWNER_REVIEW_REASON), false,
    'the lower-ranked phrase was not sent to the model and cannot trigger a hold');
  assert.equal(result.evidence.vidiqRows.length, 12);
  assert.deepEqual(result.evidence.vidiqRows.map((row) => row.keyword),
    Array.from({ length: 12 }, (_value, index) => `market phrase ${index}`));
  assert.equal(result.evidence.vidiqRows.some((row) => row.keyword === 'market phrase 12'), false);

  const selectedTitle = { ...generated,
    titles: { search: ['ARC Raiders Market Phrase 0'], hybrid: ['ARC Raiders Market Phrase 0'] } };
  const selected = addVidIQReviewGate(selectedTitle, { rows,
    sourceTitle: 'ARC Raiders first look', ownerPrimaryKeyword: 'ARC Raiders' });
  assert.equal(selected.missingEvidence.includes(VIDIQ_OWNER_REVIEW_REASON), true);
  assert.equal(selected.evidence.vidiqRows[0].usedForPackaging, true);
});

test('autopilot shortens long titles, improves context, and adds only verified chapter markers', () => {
  const base = item();
  const markers = [
    { kind: 'chapter', startSeconds: 0, title: 'Scouting the raid' },
    { kind: 'chapter', startSeconds: 60, title: 'Holding the gate' },
    { kind: 'chapter', startSeconds: 120, title: 'Escaping to extraction' }
  ];
  const row = item({
    source: { ...base.source, title: 'ARC Raiders gameplay highlights with a complete squad extraction walkthrough episode 42',
      description: 'Short description about the footage.' },
    context: { takeaways: '', markers },
    package: { ...base.package,
      titles: { search: ['ARC Raiders Extraction Run: Clean Squad Escape'],
        hybrid: ['An Unexpected Extraction Run With the Squad'] },
      chapters: ['00:00 - Scouting the raid', '01:00 - Holding the gate', '02:00 - Escaping to extraction'],
      evidence: { chapterSource: 'owner' },
      missingEvidence: ['Three verified chapter markers, starting at 00:00, are needed']
    }
  });
  const edit = automaticVideoEdit(row);
  assert.equal(edit.title, 'ARC Raiders Extraction Run: Clean Squad Escape');
  assert.ok(edit.title.length <= 59);
  assert.ok(edit.description.indexOf(row.package.hook) < edit.description.indexOf('Chapters'));
  assert.deepEqual(descriptionChapters(edit.description, 180).map((marker) => marker.startSeconds),
    [0, 60, 120]);
  const findings = auditVideo({ ...row, source: { ...row.source, ...edit } });
  assert.equal(findings.some((finding) => finding.startsWith('The title is long')), false);
  assert.equal(findings.some((finding) => finding.includes('description gives little context')), false);
  assert.equal(findings.some((finding) => finding.includes('No verified chapter markers')), false);
  assert.equal(findings.some((finding) => finding.includes('limited evidence')), false);

  const unverified = item({ package: { ...base.package,
    chapters: ['00:00 - Scouting', '01:00 - Holding', '02:00 - Extraction'],
    evidence: { chapterSource: 'owner' } } });
  const unsafeEdit = automaticVideoEdit(unverified);
  assert.doesNotMatch(unsafeEdit.description, /Chapters/);
  assert.ok(auditVideo({ ...unverified, source: { ...unverified.source, ...unsafeEdit } })
    .some((finding) => finding.includes('No verified chapter markers')));
});

test('automatic SEO updates pause when generated title or description duplicates channel copy', () => {
  const duplicate = item({ package: { ...item().package,
    metadataConflicts: [{ kind: 'title', videoId: 'older-video' }] } });
  assert.throws(() => automaticVideoEdit(duplicate), /closely matches existing channel metadata/);
  assert.throws(() => automaticVideoEdit(item({
    package: { ...item().package, metadataCatalogComplete: false }
  })), /metadata catalog is incomplete/i);
});

test('publisher blocks metadata and thumbnail edits when duplicate metadata needs owner review', async () => {
  const baseRow = item();
  const row = item({ package: { ...baseRow.package,
    metadataConflicts: [{ kind: 'title', videoId: 'older-video', title: 'ARC Raiders Gameplay Highlights' }] } });
  const calls = [];
  let outcome;
  const publisher = createSeoPublisher({
    store: {
      getSeoVideo: async () => row,
      markSeoAutoResult: async (_id, result) => { outcome = result; calls.push('record-result'); }
    },
    youtube: {
      ownedChannel: async () => { calls.push('read-channel'); return { id: 'channel-1' }; },
      assertTargetChannel: async () => calls.push('assert-channel'),
      getVideo: async () => { calls.push('read-video'); return {}; },
      updateVideoSeo: async () => calls.push('update-metadata'),
      setThumbnail: async () => calls.push('update-thumbnail')
    },
    logger: { info() {}, warn() {} }
  });

  const result = await publisher.publishVideo(row.videoId);

  assert.deepEqual(calls, ['record-result']);
  assert.equal(result.state, 'skipped');
  assert.equal(result.thumbnailState, 'skipped');
  assert.match(result.reason, /owner review is required/);
  assert.match(result.thumbnailReason, /all automatic seo edits are blocked/i);
});

test('automatic SEO edits only public videos and enforces evidence gates', () => {
  for (const privacyStatus of ['scheduled', 'private', 'unlisted']) {
    assert.throws(() => automaticVideoEdit(item({
      source: { ...item().source, privacyStatus }
    })), /Only public videos/);
  }
  assert.throws(() => automaticVideoEdit(item({ analysis: null })), /Video analysis, owner takeaways/);
  assert.throws(() => automaticVideoEdit(item({
    package: { ...item().package, missingEvidence: ['Script or key takeaways needed'] }
  })), /insufficient evidence/);
});

test('regeneration replaces prior generated copy without duplicating it', () => {
  const first = item();
  const edit = automaticVideoEdit(first);
  const next = item({
    source: { ...first.source, ...edit },
    applied: { ...edit, originalDescription: first.source.description,
      originalTags: first.source.tags }
  });
  const repeated = automaticVideoEdit(next);
  assert.equal(repeated.description, edit.description);
  assert.deepEqual(repeated.tags, edit.tags);
});

test('a full existing description still permits title and tag improvements without losing its text', () => {
  const longDescription = 'Original links and disclosures. '.repeat(155).trim();
  const row = item({ source: { ...item().source, description: longDescription } });
  const edit = automaticVideoEdit(row);
  assert.equal(edit.description, longDescription);
  assert.equal(edit.title, 'ARC Raiders Gameplay Highlights');
  assert.deepEqual(edit.tags, ['ARC Raiders', 'gaming highlights', '@saevond']);
});

test('public metadata-only packages can use a substantial existing description as evidence', () => {
  const description = 'Owner-written match context with the game, location, and sequence of events. '.repeat(3);
  const row = item({
    source: { ...item().source, description },
    context: { takeaways: '' },
    analysis: null,
    package: { ...item().package, missingEvidence: ['Three verified chapter markers are needed'] }
  });
  const edit = automaticVideoEdit(row);
  assert.equal(edit.title, 'ARC Raiders Gameplay Highlights');
  assert.match(edit.description, /Owner-written match context/);
  assert.doesNotMatch(edit.description, /\[Add verified chapters/);
});

test('description length uses YouTube UTF-8 byte limit', () => {
  const original = `Gameplay notes: ${'🎮'.repeat(1230)}`;
  assert.ok(Buffer.byteLength(original, 'utf8') < 5000);
  const edit = automaticVideoEdit(item({ source: { ...item().source, description: original } }));
  assert.ok(edit.description === original);
  assert.ok(Buffer.byteLength(edit.description, 'utf8') <= 5000);
});

test('publisher does not write private or unlisted video metadata', async () => {
  for (const privacyStatus of ['private', 'unlisted']) {
    const row = item({ source: { ...item().source, privacyStatus } });
    const writes = [];
    const store = {
      getSeoVideo: async () => row,
      markSeoApplied: async () => writes.push('applied'),
      markSeoAutoResult: async () => writes.push('result'),
      upsertSeoVideo: async () => writes.push('source')
    };
    const youtube = {
      ownedChannel: async () => writes.push('channel'),
      assertTargetChannel: async () => writes.push('assert-channel'),
      getVideo: async () => writes.push('read-video'),
      updateVideoSeo: async () => writes.push('update-video')
    };
    const publisher = createSeoPublisher({ store, youtube, logger: { info() {}, warn() {} } });
    await publisher.publishVideo(row.videoId);
    assert.deepEqual(writes, []);
  }
});

test('publisher rechecks a pending package against current channel metadata', async () => {
  const row = item();
  const writes = [];
  const publisher = createSeoPublisher({
    store: {
      getSeoVideo: async () => row,
      markSeoAutoResult: async () => writes.push('record')
    },
    youtube: {
      ownedChannel: async () => writes.push('read-channel'),
      assertTargetChannel: async () => writes.push('assert-channel'),
      getVideo: async () => writes.push('read-video'),
      updateVideoSeo: async () => writes.push('update-metadata'),
      setThumbnail: async () => writes.push('update-thumbnail')
    },
    logger: { info() {}, warn() {} }
  });
  const result = await publisher.publishVideo(row.videoId, [{
    videoId: 'older-video',
    title: row.package.titles.hybrid[0],
    description: 'Older description with enough distinct words for a non-matching description.'
  }]);

  assert.deepEqual(writes, ['record']);
  assert.equal(result.state, 'skipped');
  assert.equal(result.thumbnailState, 'skipped');
  assert.match(result.reason, /owner review is required/);
});

test('autopilot rechecks a duplicate held for owner review and resumes after the conflict clears', async () => {
  const base = item();
  const generatedAt = base.generatedAt;
  const row = item({
    autoResult: {
      state: 'skipped',
      reason: 'Generated title or description closely matches existing channel metadata; owner review is required',
      at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
      packageGeneratedAt: generatedAt,
      autopilotVersion: SEO_AUTOPILOT_VERSION,
      thumbnailState: 'skipped',
      thumbnailReason: 'All automatic SEO edits are blocked while metadata is in owner review'
    },
    package: { ...base.package,
      metadataConflicts: [{ kind: 'title', videoId: 'older-video' }],
      missingEvidence: [...base.package.missingEvidence,
        'Generated title closely matches another public video; owner review is required'] }
  });
  let outcome;
  let metadataWrites = 0;
  const publisher = createSeoPublisher({
    store: {
      getSeoVideo: async () => row,
      getSeoSyncState: async () => ({ channelId: 'channel-1' }),
      seoUpdatesToday: async () => 0,
      markSeoApplied: async () => {},
      upsertSeoVideo: async () => {},
      markSeoAutoResult: async (_id, result) => { outcome = result; }
    },
    youtube: {
      ownedChannel: async () => ({ id: 'channel-1' }),
      assertTargetChannel: async () => {},
      getVideo: async () => ({ snippet: { ...row.source, categoryId: '20' },
        status: { privacyStatus: 'public' } }),
      updateVideoSeo: async () => { metadataWrites += 1; }
    },
    logger: { info() {}, warn() {} }
  });

  const result = await publisher.publishVideo(row.videoId, [], { catalogComplete: true });

  assert.equal(metadataWrites, 1);
  assert.equal(result.state, 'applied');
  assert.equal(outcome.state, 'applied');
  assert.deepEqual(row.package.metadataConflicts, [{ kind: 'title', videoId: 'older-video' }]);
});

test('publisher skips when live visibility differs from the scanned visibility', async () => {
  let updates = 0;
  let result;
  const base = item();
  const row = item({
    source: { ...base.source, privacyStatus: 'public' }
  });
  const store = {
    getSeoVideo: async () => row,
    getSeoSyncState: async () => ({ channelId: 'channel-1' }),
    markSeoAutoResult: async (_id, value) => { result = value; }
  };
  const youtube = {
    ownedChannel: async () => ({ id: 'channel-1' }),
    assertTargetChannel: async () => {},
    getVideo: async () => ({ snippet: { ...row.source, categoryId: '20' },
      status: { privacyStatus: 'unlisted' } }),
    updateVideoSeo: async () => { updates += 1; }
  };
  const publisher = createSeoPublisher({ store, youtube, logger: { info() {}, warn() {} } });
  await publisher.publishVideo(row.videoId);
  assert.equal(updates, 0);
  assert.equal(result.state, 'skipped');
  assert.match(result.reason, /visibility changed/);
});

test('publisher stops its batch after the first daily quota error and returns the reset time', async () => {
  const row = item();
  let result = null;
  let videoReads = 0;
  const quotaError = Object.assign(new Error('The YouTube Data API quota was exceeded'), {
    response: { status: 403, data: { error: { errors: [{ reason: 'quotaExceeded' }] } } }
  });
  const store = {
    listSeoAutoCandidates: async () => ['one', 'two', 'three'].map((videoId) => ({ videoId })),
    getSeoVideo: async () => row,
    getSeoSyncState: async () => ({ channelId: 'channel-1' }),
    markSeoAutoResult: async (_id, value) => { result = value; }
  };
  const youtube = {
    ownedChannel: async () => ({ id: 'channel-1' }),
    assertTargetChannel: async () => {},
    getVideo: async () => { videoReads += 1; throw quotaError; },
    updateVideoSeo: async () => { throw new Error('A quota failure must not proceed to writes'); }
  };
  const publisher = createSeoPublisher({ store, youtube, logger: { info() {}, warn() {} } });
  const outcome = await publisher.publishPending(3);

  assert.equal(videoReads, 1);
  assert.equal(outcome.processed, 1);
  assert.equal(outcome.quotaBlocked, true);
  assert.ok(outcome.quotaRetryAt > Date.now());
  assert.equal(result.state, 'retry');
});

test('publisher does not change an active public livestream', async () => {
  const row = item();
  let updated = false;
  let outcome;
  const publisher = createSeoPublisher({
    store: {
      getSeoVideo: async () => row,
      getSeoSyncState: async () => ({ channelId: 'channel-1' }),
      markSeoAutoResult: async (_id, result) => { outcome = result; }
    },
    youtube: {
      ownedChannel: async () => ({ id: 'channel-1' }),
      assertTargetChannel: async () => {},
      getVideo: async () => ({
        snippet: { ...row.source, categoryId: '20', liveBroadcastContent: 'live' },
        status: { privacyStatus: 'public' }
      }),
      updateVideoSeo: async () => { updated = true; }
    },
    logger: { warn() {}, info() {} }
  });
  await publisher.publishVideo(row.videoId);
  assert.equal(updated, false);
  assert.equal(outcome.state, 'retry');
  assert.ok(Date.parse(outcome.liveRetryAfter) > Date.now() + 5 * 60 * 60 * 1000);
  row.autoResult = outcome;
  assert.equal(await publisher.publishVideo(row.videoId), outcome);
});

test('publisher rejects a wrong channel, changed metadata, and exhausted daily budget', async () => {
  const row = item();
  const info = [];
  const cases = [
    { channelId: 'another-channel', title: row.source.title, budget: 0,
      reason: /not on the connected channel/, state: 'skipped' },
    { channelId: 'channel-1', title: 'Owner edited this video', budget: 0,
      reason: /metadata changed.*owner review/i, state: 'skipped' },
    { channelId: 'channel-1', title: row.source.title, budget: 50,
      reason: /budget reached/, state: 'deferred' }
  ];
  for (const value of cases) {
    let outcome;
    let updated = false;
    const publisher = createSeoPublisher({
      store: {
        getSeoVideo: async () => row,
        getSeoSyncState: async () => ({ channelId: 'channel-1' }),
        seoUpdatesToday: async () => value.budget,
        markSeoAutoResult: async (_id, result) => { outcome = result; }
      },
      youtube: {
        ownedChannel: async () => ({ id: 'channel-1' }),
        assertTargetChannel: async () => {},
        getVideo: async () => ({
          snippet: { ...row.source, channelId: value.channelId, title: value.title,
            categoryId: '20', liveBroadcastContent: 'none' },
          status: { privacyStatus: 'public' }
        }),
        updateVideoSeo: async () => { updated = true; }
      },
      logger: { warn() {}, info: (message) => info.push(message) }
    });
    const result = await publisher.publishVideo(row.videoId);
    assert.equal(updated, false);
    assert.match(result.reason, value.reason);
    assert.equal(result.state, value.state);
    if (value.state === 'deferred') assert.equal(outcome, undefined);
    else assert.equal(outcome.state, value.state);
  }
  assert.ok(info.some((message) => /Pacific quota day resets/.test(message)));
});

test('a stale SEO package is held after owner metadata changes and is not retried', async () => {
  const row = item();
  let currentReads = 0;
  let writes = 0;
  const store = {
    getSeoVideo: async () => row,
    getSeoSyncState: async () => ({ channelId: 'channel-1' }),
    markSeoAutoResult: async (_id, result) => { row.autoResult = result; }
  };
  const youtube = {
    ownedChannel: async () => ({ id: 'channel-1' }),
    assertTargetChannel: async () => {},
    getVideo: async () => {
      currentReads += 1;
      return { snippet: { ...row.source, title: 'Owner edited this video', categoryId: '20',
        liveBroadcastContent: 'none' }, status: { privacyStatus: 'public' } };
    },
    updateVideoSeo: async () => { writes += 1; },
    setThumbnail: async () => { writes += 1; }
  };
  const publisher = createSeoPublisher({ store, youtube, logger: { info() {}, warn() {} } });

  const first = await publisher.publishVideo(row.videoId);
  const second = await publisher.publishVideo(row.videoId);

  assert.equal(first.state, 'skipped');
  assert.match(first.reason, /owner review is required/i);
  assert.equal(first.thumbnailState, 'skipped');
  assert.equal(second.state, 'skipped');
  assert.equal(currentReads, 1, 'the same stale package should not re-read or retry every scan');
  assert.equal(writes, 0, 'owner-edited metadata must never be overwritten');
});

test('publisher retries a missing source thumbnail after the existing one-hour backoff', async () => {
  const row = item();
  let savedResult = null;
  let fetches = 0;
  let thumbnailWrites = 0;
  const store = {
    getSeoVideo: async () => row,
    getSeoSyncState: async () => ({ channelId: 'channel-1' }),
    seoUpdatesToday: async () => 0,
    markSeoApplied: async () => {},
    upsertSeoVideo: async () => {},
    markSeoAutoResult: async (_id, result) => { savedResult = result; row.autoResult = result; }
  };
  const youtube = {
    ownedChannel: async () => ({ id: 'channel-1' }),
    assertTargetChannel: async () => {},
    getVideo: async () => ({ snippet: { ...row.source, channelId: 'channel-1', categoryId: '20',
      liveBroadcastContent: 'none', thumbnails: {
        high: { url: 'https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg', width: 480, height: 360 },
        standard: { url: 'https://i.ytimg.com/vi/abcdefghijk/sddefault.jpg', width: 640, height: 480 }
      } }, status: { privacyStatus: 'public' } }),
    updateVideoSeo: async () => {},
    setThumbnail: async () => { thumbnailWrites += 1; }
  };
  const publisher = createSeoPublisher({
    store, youtube, logger: { info() {}, warn() {} },
    fetchImpl: async () => { fetches += 1; return { ok: false, status: 404 }; }
  });

  const result = await publisher.publishVideo(row.videoId);

  assert.equal(result.state, 'applied');
  assert.equal(result.thumbnailState, 'retry');
  assert.match(result.thumbnailReason, /retry in one hour/i);
  assert.equal(savedResult.thumbnailState, 'retry');
  assert.equal(fetches, 2);
  assert.equal(thumbnailWrites, 0);
});

test('publisher respects an already applied package and retries temporary API failures', async () => {
  const row = item();
  let calls = 0;
  let result;
  const store = {
    getSeoVideo: async () => row,
    getSeoSyncState: async () => ({ channelId: 'channel-1' }),
    markSeoAutoResult: async (_id, value) => { result = value; }
  };
  const youtube = {
    ownedChannel: async () => ({ id: 'channel-1' }),
    assertTargetChannel: async () => {},
    getVideo: async () => ({ snippet: { ...row.source, categoryId: '20' },
      status: { privacyStatus: 'public' } }),
    updateVideoSeo: async () => {
      calls += 1;
      const error = new Error('YouTube temporarily unavailable');
      error.status = 503;
      throw error;
    }
  };
  const publisher = createSeoPublisher({ store, youtube, logger: { warn() {}, info() {} } });
  await publisher.publishVideo(row.videoId);
  assert.equal(result.state, 'retry');
  assert.equal(calls, 1);
  row.autoResult = { state: 'applied', packageGeneratedAt: row.generatedAt,
    autopilotVersion: SEO_AUTOPILOT_VERSION };
  await publisher.publishVideo(row.videoId);
  assert.equal(calls, 1);
});

test('publisher reprocesses older same-package results once after an autopilot fix', async () => {
  const row = item();
  row.autoResult = {
    state: 'applied',
    packageGeneratedAt: row.generatedAt,
    thumbnailState: 'applied',
    thumbnailAt: '2026-10-01T00:00:00.000Z'
  };
  let updateCalls = 0;
  let savedResult = null;
  const store = {
    getSeoVideo: async () => row,
    getSeoSyncState: async () => ({ channelId: 'channel-1' }),
    markSeoAutoResult: async (_id, value) => { row.autoResult = value; savedResult = value; },
    markSeoApplied: async (_id, value) => { row.applied = value; },
    upsertSeoVideo: async (_id, value) => { row.source = value; }
  };
  const youtube = {
    ownedChannel: async () => ({ id: 'channel-1' }),
    assertTargetChannel: async () => {},
    getVideo: async () => ({ snippet: { ...row.source, categoryId: '20' },
      status: { privacyStatus: 'public' } }),
    updateVideoSeo: async () => { updateCalls += 1; }
  };
  const publisher = createSeoPublisher({ store, youtube, logger: { warn() {}, info() {} } });

  const replayed = await publisher.publishVideo(row.videoId);
  assert.equal(replayed.state, 'applied');
  assert.equal(savedResult.autopilotVersion, SEO_AUTOPILOT_VERSION);
  assert.equal(updateCalls, 1);

  await publisher.publishVideo(row.videoId);
  assert.equal(updateCalls, 1, 'the current result must not be applied repeatedly');
});

test('channel keywords derive from analyzed public videos and retain existing description', async () => {
  const publicRow = item();
  const privateRow = item({ source: { ...item().source, privacyStatus: 'private' },
    package: { ...item().package, primaryKeyword: 'secret keyword' } });
  assert.deepEqual(channelSuggestions([publicRow, privateRow]), ['ARC Raiders']);
  const edit = channelEdit({ title: 'Saevond', description: 'Existing channel identity.',
    keywords: 'gaming', id: 'channel-1' }, ['ARC Raiders']);
  assert.deepEqual(edit, { description: 'Existing channel identity.', keywords: 'gaming "ARC Raiders"' });
  let saved = null;
  const publisher = createSeoPublisher({
    store: {
      getSeoSyncState: async () => ({ channelId: 'channel-1' }),
      listSeoChannelCandidates: async () => [publicRow, privateRow],
      listSeoVideos: async () => { throw new Error('Channel should use public package candidates'); }
    },
    youtube: {
      channelSeo: async () => ({ title: 'Saevond', description: 'Existing channel identity.',
        keywords: 'gaming', id: 'channel-1' }),
      assertTargetChannel: async () => {},
      updateChannelSeo: async (_current, value) => { saved = value; }
    },
    logger: { info() {}, warn() {} }
  });
  await publisher.updateChannel();
  assert.deepEqual(saved, edit);
});

test('worker independently analyzes older public package and respects provider cooldown', async () => {
  let staged = 0, saved = 0, calls = 0;
  const state = { channelId: 'channel-1', recentAt: new Date().toISOString(),
    completed: true, viewPriorityScanVersion: 1, enabled: true };
  const store = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async () => {},
    listSeoNeedsAnalysis: async () => [{ videoId: 'abcdefghijk',
      source: { channelId: 'channel-1', privacyStatus: 'public', durationSeconds: 60 }, context: {} }],
    getVideoAnalysis: async () => null,
    saveVideoAnalysis: async () => { saved += 1; },
    stageSeoEvidenceRefresh: async () => { staged += 1; return true; },
    updateSeoContext: async () => assert.fail('Do not erase the existing package'),
    seoCounts: async () => ({ attemptedToday: 1 })
  };
  const youtube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Saevond', uploads: 'uploads-1' })
  };
  const worker = createSeoWorker({ store, youtube, env: {
    ENABLE_VIDEO_ANALYSIS: 'true', SEO_AI_API_KEY: 'test', SEO_AI_MODEL: 'gemini-model',
    SEO_AI_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    SEO_DAILY_LIMIT: '1', SEO_AI_MIN_INTERVAL_MS: '0'
  }, analyze: async () => { calls += 1; return { model: 'gemini-model' }; },
  logger: { info() {}, warn() {}, error() {} } });
  await worker.run();
  assert.equal(staged, 1);
  assert.equal(saved, 1);
  state.videoAnalysisBlockedUntil = new Date(Date.now() + 3600000).toISOString();
  await worker.run();
  assert.equal(staged, 1);
  assert.equal(calls, 1);
});

test('automatic publishing requires the explicit owner-approved setting', async () => {
  const store = {
    listSeoAutoCandidates: async () => [],
    getSeoSyncState: async () => ({ enabled: true }),
    seoCounts: async () => ({ statuses: {}, attemptedToday: 0 })
  };
  const youtube = { updateVideoSeo: async () => {} };
  for (const [setting, expected] of [[undefined, false], ['false', false], ['true', true]]) {
    const worker = createSeoWorker({ store, youtube, env: { SEO_AUTO_PUBLISH: setting } });
    assert.equal((await worker.status()).autoPublishEnabled, expected);
  }
});

test('worker analyzes a public upload, publishes its SEO, and updates channel keywords once', async () => {
  const visibility = ['public', 'private', 'unlisted'];
  const original = new Map(visibility.map((privacyStatus, index) => {
    const id = `video-${index}`;
    return [id, {
      id, snippet: { title: `ARC Raiders match ${index}`, description: privacyStatus === 'public'
        ? 'Original links: https://example.com'
        : 'ARC Raiders gameplay details from the recorded match. '.repeat(4),
        tags: ['ARC Raiders'], channelId: 'channel-1', categoryId: '20',
        publishedAt: '2026-10-01T10:00:00.000Z', liveBroadcastContent: 'none' },
      status: { privacyStatus }, contentDetails: { duration: 'PT3M' }, etag: `etag-${index}`
    }];
  }));
  const rows = new Map();
  const events = [];
  let sync = { enabled: true, completed: false, cursor: null };
  let channelKeywords = 'gaming';
  const store = {
    upsertSeoVideo: async (id, source) => {
      rows.set(id, { ...(rows.get(id) || { videoId: id, status: 'queued', context: {} }), source });
    },
    getSeoSyncState: async () => sync,
    saveSeoSyncState: async (state) => { sync = state; },
    listSeoAutoCandidates: async () => [...rows.values()].filter((row) =>
      row.package && row.source.privacyStatus === 'public' && !row.autoResult),
    listSeoChannelCandidates: async () => [...rows.values()].filter((row) =>
      row.source.privacyStatus === 'public' && row.package),
    listSeoVideos: async () => { throw new Error('Channel should use public package candidates'); },
    getSeoVideo: async (id) => rows.get(id),
    getVideoAnalysis: async () => null,
    saveVideoAnalysis: async (id, analysis) => { rows.get(id).analysis = analysis; },
    seoCounts: async () => ({ statuses: {}, attemptedToday: 0 }),
    listPublicSeoMetadata: async (_channelId, limit) => {
      assert.equal(limit, 5000);
      return [...rows.values()].filter((row) => row.source?.privacyStatus === 'public').map((row) => ({
        videoId: row.videoId, title: row.source.title, description: row.source.description
      }));
    },
    countPublicSeoVideos: async (_channelId) => [...rows.values()]
      .filter((row) => row.source?.privacyStatus === 'public').length,
    claimSeoVideo: async () => {
      const row = [...rows.values()].find((candidate) =>
        candidate.status === 'queued' && candidate.source.privacyStatus === 'public');
      if (!row) return null;
      row.status = 'generating';
      return { ...row, claimToken: 'claim-1', attempts: 1 };
    },
    finishSeoVideo: async (id, _token, generated) => {
      Object.assign(rows.get(id), { package: generated, status: 'ready',
        generatedAt: '2026-10-02T00:00:00.000Z' });
    },
    markSeoApplied: async (id, applied) => { rows.get(id).applied = applied; },
    markSeoAutoResult: async (id, result) => { rows.get(id).autoResult = result; },
    seoUpdatesToday: async () => 0
  };
  const youtube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Saevond', uploads: 'uploads-1' }),
    uploadsPage: async () => ({ ids: [...original.keys()], nextPageToken: null }),
    videoMetadata: async (ids) => ids.map((id) => original.get(id)),
    getVideo: async (id) => original.get(id),
    assertTargetChannel: async (id) => { assert.equal(id, 'channel-1'); },
    channelSeo: async () => ({ id: 'channel-1', title: 'Saevond',
      description: 'Original channel description', keywords: channelKeywords }),
    updateVideoSeo: async (id, video, edit) => {
      assert.equal(video.status.privacyStatus, rows.get(id).source.privacyStatus);
      assert.equal(Object.hasOwn(edit, 'status'), false);
      events.push(['video', id]);
      Object.assign(video.snippet, edit);
    },
    updateChannelSeo: async (_channel, edit) => {
      events.push(['channel', edit]);
      channelKeywords = edit.keywords;
    }
  };
  const diagnostics = [];
  const vidiqCalls = [];
  const vidiqMarket = { research: async (source) => {
    vidiqCalls.push(source);
    assert.equal(source.privacyStatus, 'public', 'private and unlisted catalog entries must not be sent to VidIQ');
    return { source: 'vidIQ_MCP_read_only', query: 'ARC Raiders gameplay',
      observedAt: '2026-10-03T12:00:00.000Z', rows: [{ keyword: 'ARC Raiders match 0',
        sourceSupport: 'candidate_phrase_overlap', sourceOwnerTokenOverlap: true,
        supportSources: ['source_title'], usedForPackaging: false }] };
  } };
  const worker = createSeoWorker({ store, youtube, env: {
    SEO_AUTO_PUBLISH: 'true', ENABLE_VIDEO_ANALYSIS: 'true',
    SEO_AI_API_KEY: 'fixture-key', SEO_AI_MODEL: 'fixture-model',
    VIDEO_ANALYSIS_API_KEY: 'fixture-key', SEO_DAILY_LIMIT: '3'
  }, logger: {
    info: (message) => diagnostics.push(message), warn: (message) => diagnostics.push(message),
    error: (message) => diagnostics.push(message)
  }, vidiqMarket, analyze: async (url) => {
    assert.match(url, /video-0$/);
    events.push(['analysis', 'video-0']);
    return { summary: 'An ARC Raiders match' };
  }, generate: async (source, _context, options) => {
    const id = 'video-' + source.title.split(' ').at(-1);
    assert.equal(source.privacyStatus, 'public');
    assert.equal(options.analysis.summary, 'An ARC Raiders match');
    assert.equal(options.marketEvidence.vidiq.rows[0].keyword, 'ARC Raiders match 0');
    events.push(['package', id]);
    return { ...item().package, missingEvidence: [] };
  } });
  await worker.run();
  assert.deepEqual(events.map(([kind]) => kind), ['analysis', 'package', 'video', 'channel']);
  assert.equal(rows.get('video-0').autoResult.state, 'applied');
  assert.equal(rows.get('video-0').applied.privacyStatus, 'public');
  assert.equal(rows.get('video-0').source.privacyStatus, 'public');
  assert.equal(vidiqCalls.length, 1);
  assert.equal(rows.get('video-0').package.evidence.vidiqRows[0].usedForPackaging, false);
  assert.equal(rows.get('video-0').package.missingEvidence.some((warning) => /VidIQ-informed phrase/.test(warning)), false,
    'an unused VidIQ suggestion must not slow normal automatic SEO publishing');
  for (const id of ['video-1', 'video-2']) {
    assert.equal(rows.get(id).package, undefined);
    assert.equal(rows.get(id).autoResult, undefined);
    assert.equal(rows.get(id).applied, undefined);
    assert.equal(original.get(id).snippet.title, 'ARC Raiders match ' + id.slice(-1));
  }
  assert.equal(channelKeywords, 'gaming "ARC Raiders"');
  assert.ok(diagnostics.some((line) => line.includes('providerConfigured":true')));
  await worker.run();
  assert.equal(events.length, 4);
});

test('fresh private uploads receive a current-market SEO package without YouTube writes', async () => {
  const recentAt = new Date().toISOString();
  const state = { channelId: 'channel-1', channelTitle: 'Saevond', recentAt,
    completed: true, viewPriorityScanVersion: 1, enabled: true };
  const source = { title: 'ARC Raiders squad extraction', description: 'Owner notes describe the observed match. '.repeat(3),
    tags: [], channelId: 'channel-1', privacyStatus: 'private', publishedAt: recentAt, viewCount: null,
    durationSeconds: 900 };
  let claimed = false;
  let row = { videoId: 'private-video', source, context: { takeaways: 'The squad reached extraction.' },
    status: 'queued', package: null };
  let generatedOptions;
  let videoReads = 0;
  let metadataWrites = 0;
  let thumbnailWrites = 0;
  const market = { research: async (currentSource) => {
    assert.equal(currentSource.privacyStatus, 'private');
    return { game: 'ARC Raiders', observedAt: recentAt, windowDays: 7,
      metrics: { sampleCount: 12, medianViewsPerDay: 100, p90ViewsPerDay: 250, confidence: 0.4 },
      terms: [{ phrase: 'squad extraction', score: 0.8, sampleCount: 4 }],
      samples: [{ id: 'example', title: 'ARC Raiders squad extraction', viewCount: 700,
        estimatedViewsPerDay: 100, smoothedViewsPerDay: 90 }] };
  } };
  const store = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async () => {},
    listPublicSeoMetadata: async () => [],
    countPublicSeoVideos: async () => 0,
    listSeoAutoCandidates: async () => [],
    listSeoChannelCandidates: async () => [],
    seoCounts: async () => ({ attemptedToday: 0 }),
    claimSeoVideo: async () => {
      if (claimed) return null;
      claimed = true;
      return { ...row, claimToken: 'claim', attempts: 1 };
    },
    finishSeoVideo: async (_id, _token, generated) => {
      row = { ...row, package: generated, status: 'ready', generatedAt: recentAt };
    },
    getSeoVideo: async () => row,
    markSeoAutoResult: async () => {},
    seoUpdatesToday: async () => 0
  };
  const youtube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Saevond', uploads: 'uploads-1' }),
    channelSeo: async () => ({ id: 'channel-1', title: 'Saevond', description: 'Existing channel description',
      keywords: 'gaming' }),
    assertTargetChannel: async () => {},
    updateChannelSeo: async () => {},
    getVideo: async () => { videoReads += 1; throw new Error('Private package must not fetch for publishing'); },
    updateVideoSeo: async () => { metadataWrites += 1; },
    setThumbnail: async () => { thumbnailWrites += 1; }
  };
  const worker = createSeoWorker({ store, youtube, market, env: { SEO_AUTO_PUBLISH: 'true',
    SEO_AI_API_KEY: 'test', SEO_AI_MODEL: 'test-model', SEO_DAILY_LIMIT: '1' },
  generate: async (_source, _context, options) => {
    generatedOptions = options;
    return { ...item().package, missingEvidence: [] };
  }, logger: { info() {}, warn() {}, error() {} } });

  await worker.run();

  assert.equal(row.status, 'ready');
  assert.equal(row.package.primaryKeyword, 'ARC Raiders');
  assert.equal(generatedOptions.marketEvidence.metrics.sampleCount, 12);
  assert.equal(videoReads, 0);
  assert.equal(metadataWrites, 0);
  assert.equal(thumbnailWrites, 0);
  assert.equal(row.source.privacyStatus, 'private');
});

test('worker reports missing YouTube connection once without accessing the catalog', async () => {
  const logs = [];
  const worker = createSeoWorker({ store: {}, youtube: {
    isConnected: async () => false,
    ownedChannel: async () => { throw new Error('Should not scan'); }
  }, logger: { info: (line) => logs.push(line) } });
  await worker.run();
  await worker.run();
  assert.deepEqual(logs, ['SEO worker idle: YouTube is not connected']);
});

test('persisted YouTube daily quota pauses the SEO worker before any Data API reads', async () => {
  const state = { youtubeDataApiBlockedUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString() };
  let channelReads = 0;
  let claims = 0;
  const worker = createSeoWorker({
    store: { getSeoSyncState: async () => state,
      claimSeoVideo: async () => { claims += 1; return null; } },
    youtube: { isConnected: async () => true,
      ownedChannel: async () => { channelReads += 1; return { id: 'channel-1' }; } },
    logger: { info() {} }
  });

  await worker.run();

  assert.equal(channelReads, 0);
  assert.equal(claims, 0);
});

test('one-time owner approval resumes a paused catalog, then respects a later manual pause', async () => {
  let state = { channelId: 'channel-1', recentAt: new Date().toISOString(),
    completed: true, viewPriorityScanVersion: 1, enabled: false };
  const logs = [];
  const store = {
    getSeoSyncState: async () => state,
    saveSeoSyncState: async (updated) => { state = updated; },
    listSeoAutoCandidates: async () => [],
    listSeoVideos: async () => []
  };
  const youtube = {
    isConnected: async () => true,
    ownedChannel: async () => ({ id: 'channel-1', title: 'Saevond', uploads: 'uploads-1' }),
    updateVideoSeo: async () => { throw new Error('No eligible video'); },
    channelSeo: async () => ({ id: 'channel-1', title: 'Saevond',
      description: 'Original channel description', keywords: '' }),
    assertTargetChannel: async () => {}
  };
  const worker = createSeoWorker({ store, youtube, env: {
    SEO_AUTO_PUBLISH: 'true', SEO_OWNER_APPROVAL_ID: 'public-seo-rollout-2026-10-02'
  }, logger: { info: (line) => logs.push(line), warn: (line) => logs.push(line) } });
  await worker.run();
  assert.equal(state.enabled, true);
  assert.equal(state.ownerApprovalId, 'public-seo-rollout-2026-10-02');
  assert.ok(logs.includes('SEO backfill resumed by one-time owner approval'));
  state = { ...state, enabled: false };
  await worker.run();
  assert.equal(state.enabled, false);
  assert.equal(logs.filter((line) => line === 'SEO backfill resumed by one-time owner approval').length, 1);
});

test('automatic SEO removes its own missing-chapters placeholder without inventing chapters or prioritizing tags', () => {
  const base = item();
  const row = item({
    source: { ...base.source, tags: [],
      description: `Short existing description.\n[Add verified chapters after reviewing footage]` }
  });
  const edit = automaticVideoEdit(row);
  assert.doesNotMatch(edit.description, /\[Add verified chapters after reviewing footage\]/i);
  assert.doesNotMatch(edit.description, /^Chapters$/m);
  const findings = auditVideo(row);
  assert.ok(findings.some((finding) => /chapter markers/i.test(finding)));
  assert.equal(findings.some((finding) => /video tags/i.test(finding)), false);
});

test('Google invalid_grant is retried with its OAuth detail preserved for reconnect recovery', async () => {
  const row = item();
  let result;
  const error = Object.assign(new Error('Request failed with status code 400'), {
    status: 400,
    response: { status: 400, data: {
      error: 'invalid_grant',
      error_description: 'Token has been expired or revoked.'
    } }
  });
  const publisher = createSeoPublisher({
    store: {
      getSeoVideo: async () => row,
      getSeoSyncState: async () => ({ channelId: 'channel-1' }),
      markSeoAutoResult: async (_id, value) => { result = value; }
    },
    youtube: {
      ownedChannel: async () => ({ id: 'channel-1' }),
      assertTargetChannel: async () => {},
      getVideo: async () => { throw error; }
    },
    logger: { warn() {}, info() {} }
  });
  await publisher.publishVideo(row.videoId);
  assert.equal(result.state, 'retry');
  assert.equal(result.thumbnailState, 'retry');
  assert.match(result.reason, /invalid_grant/i);
  assert.match(result.reason, /expired or revoked/i);
});

test('permanent permission errors are skipped but quota and transient errors retry', () => {
  assert.equal(retryablePublishError({ status: 403, message: 'Video is not on the connected channel' }), false);
  assert.equal(retryablePublishError({ status: 403, response: { data: { error: {
    errors: [{ reason: 'quotaExceeded' }] } } } }), true);
  assert.equal(retryablePublishError({ status: 503, message: 'Temporary YouTube outage' }), true);
  assert.equal(retryablePublishError({ code: 'ECONNRESET' }), true);
  assert.equal(retryablePublishError({ status: 409, message: 'Metadata changed' }), false);
  assert.equal(retryablePublishError({ status: 409,
    message: 'YouTube metadata changed since the package was generated' }), false);
  assert.equal(retryablePublishError({ status: 409,
    message: 'Video visibility changed since the catalog scan' }), false);
});

test('730-day review queue simulation settles safe packages, retries transient errors, and preserves visibility', async (t) => {
  const priorLimit = process.env.SEO_AUTO_DAILY_LIMIT;
  process.env.SEO_AUTO_DAILY_LIMIT = '50';
  t.after(() => {
    if (priorLimit === undefined) delete process.env.SEO_AUTO_DAILY_LIMIT;
    else process.env.SEO_AUTO_DAILY_LIMIT = priorLimit;
  });

  const rows = new Map();
  const liveVideos = new Map();
  const originalVisibility = new Map();
  for (let index = 0; index < 134; index += 1) {
    const base = item();
    const blocked = index >= 130;
    const privacyStatus = 'public';
    const description = blocked ? 'Short source description'
      : privacyStatus === 'public' ? base.source.description
        : 'Owner-provided match notes with grounded details. '.repeat(4);
    const title = 'ARC Raiders gameplay highlights with complete squad extraction walkthrough episode ' + index;
    const source = { ...base.source, title,
      description, privacyStatus };
    const chapterMarkers = index < 65 ? [
      { kind: 'chapter', startSeconds: 0, title: 'Scouting the raid' },
      { kind: 'chapter', startSeconds: 60, title: 'Holding the gate' },
      { kind: 'chapter', startSeconds: 120, title: 'Escaping to extraction' }
    ] : [];
    const row = item({
      videoId: 'review-' + index,
      status: 'needs_review',
      generatedAt: new Date(Date.UTC(2026, 0, 1) + index * 86400000).toISOString(),
      source,
      context: blocked ? { takeaways: '' }
        : privacyStatus === 'public' ? { takeaways: '', markers: chapterMarkers }
          : { takeaways: 'Owner supplied gameplay details' },
      analysis: blocked ? null : privacyStatus === 'public' ? { summary: 'Observed match' } : null,
      package: { ...base.package,
        titles: { ...base.package.titles, search: ['ARC Raiders Raid Review ' + index] },
        chapters: chapterMarkers.map((marker) =>
          new Date(marker.startSeconds * 1000).toISOString().slice(14, 19) + ' - ' + marker.title),
        evidence: chapterMarkers.length ? { chapterSource: 'owner' } : {},
        missingEvidence: blocked
          ? ['Script or key takeaways needed to confirm the description and thumbnail claims']
          : ['Three verified chapter markers, starting at 00:00, are needed'] }
    });
    rows.set(row.videoId, row);
    liveVideos.set(row.videoId, { snippet: { ...source, categoryId: '20', liveBroadcastContent: 'none' },
      status: { privacyStatus } });
    originalVisibility.set(row.videoId, privacyStatus);
  }
  for (const [index, privacyStatus] of [[134, 'private'], [135, 'unlisted']]) {
    const base = item();
    const source = { ...base.source, title: 'ARC Raiders hidden ' + privacyStatus,
      description: 'Owner supplied gameplay notes for this draft. '.repeat(4), privacyStatus };
    const row = item({
      videoId: 'review-' + index,
      status: 'needs_review',
      generatedAt: new Date(Date.UTC(2026, 0, 1) + index * 86400000).toISOString(),
      source,
      context: { takeaways: 'Owner supplied gameplay details' },
      analysis: null,
      package: { ...base.package, missingEvidence: [] }
    });
    rows.set(row.videoId, row);
    liveVideos.set(row.videoId, { snippet: { ...source, categoryId: '20', liveBroadcastContent: 'none' },
      status: { privacyStatus } });
    originalVisibility.set(row.videoId, privacyStatus);
  }

  let dailyWrites = 0;
  let maxDailyWrites = 0;
  let applied = 0;
  const updateCalls = new Map();
  const transientIds = new Set(Array.from({ length: 5 }, (_value, index) => 'review-' + index));
  const store = {
    listSeoAutoCandidates: async (limit = 20) => [...rows.values()].filter((row) =>
      row.source.privacyStatus === 'public' &&
      row.package && ['ready', 'needs_review'].includes(row.status) &&
      (!row.autoResult || row.autoResult.state === 'retry'))
      .slice(0, Math.min(50, limit)).map((row) => ({ videoId: row.videoId })),
    getSeoVideo: async (videoId) => rows.get(videoId),
    getSeoSyncState: async () => ({ channelId: 'channel-1' }),
    seoUpdatesToday: async () => dailyWrites,
    markSeoApplied: async (videoId, value) => {
      rows.get(videoId).applied = value;
      dailyWrites += 1;
      applied += 1;
      maxDailyWrites = Math.max(maxDailyWrites, dailyWrites);
    },
    upsertSeoVideo: async (videoId, nextSource) => { rows.get(videoId).source = nextSource; },
    markSeoAutoResult: async (videoId, value) => { rows.get(videoId).autoResult = value; }
  };
  const youtube = {
    ownedChannel: async () => ({ id: 'channel-1' }),
    assertTargetChannel: async () => {},
    getVideo: async (videoId) => {
      const live = liveVideos.get(videoId);
      return { snippet: { ...live.snippet }, status: { ...live.status } };
    },
    updateVideoSeo: async (videoId, video, edit) => {
      assert.equal(Object.hasOwn(edit, 'status'), false);
      assert.equal(video.status.privacyStatus, originalVisibility.get(videoId));
      const calls = (updateCalls.get(videoId) || 0) + 1;
      updateCalls.set(videoId, calls);
      if (transientIds.has(videoId) && calls === 1) {
        const error = new Error('YouTube rate limit');
        error.status = 429;
        throw error;
      }
      Object.assign(liveVideos.get(videoId).snippet, edit);
    }
  };
  const publisher = createSeoPublisher({ store, youtube, logger: { info() {}, warn() {} } });
  let settledAfterDay = null;
  for (let day = 0; day < 730; day += 1) {
    dailyWrites = 0;
    await publisher.publishPending(50);
    const pending = [...rows.values()].filter((row) => row.source.privacyStatus === 'public' &&
      (!row.autoResult || row.autoResult.state === 'retry')).length;
    if (settledAfterDay === null && pending === 0) settledAfterDay = day + 1;
  }

  assert.equal(settledAfterDay, 3);
  assert.equal(applied, 130);
  assert.equal(maxDailyWrites, 50);
  assert.equal(updateCalls.size, 130);
  assert.equal([...updateCalls.values()].filter((count) => count === 2).length, 5);
  assert.equal([...rows.values()].filter((row) => row.autoResult?.state === 'skipped').length, 4);
  assert.equal([...rows.values()].filter((row) => row.applied).length, 130);
  for (let index = 0; index < 130; index += 1) {
    const row = rows.get('review-' + index);
    const findings = auditVideo(row);
    assert.equal(findings.some((finding) => finding.startsWith('The title is long')), false);
    assert.equal(findings.some((finding) => finding.includes('description gives little context')), false);
    assert.equal(findings.some((finding) => finding.includes('No verified chapter markers')),
      index >= 65, 'only videos without timestamp evidence retain the chapter warning');
  }
  assert.ok(['review-134', 'review-135'].every((id) =>
    !rows.get(id).applied && !rows.get(id).autoResult &&
    liveVideos.get(id).snippet.title === rows.get(id).source.title));
  assert.ok([...liveVideos.entries()].every(([id, live]) =>
    live.status.privacyStatus === originalVisibility.get(id)));
});


test('SEO final tag merge never reintroduces creator aliases from old tags',()=>{
 const base=item();
 const row=item({source:{...base.source,tags:['ARC Raiders','saevond','SAEVOND','@SaEvOnD','existing keyword']},package:{...base.package,tags:['ARC Raiders','gaming highlights','saevond']}});
 const edit=automaticVideoEdit(row);
 assert.deepEqual(edit.tags.filter(t=>/^@?saevond$/i.test(t)),['@saevond']);
 assert.ok(edit.tags.includes('existing keyword'));
});

test('catalog guard permits only lossless canonical creator normalization on the designated channel',()=>{
 const {assertVideoMatchesCatalog}=require('../src/seo-publish');
 const channelId='UC8C-RJ78JgAYHcNzptz2r7w';
 const base=item();const row={...base,source:{...base.source,channelId,tags:['ARC Raiders','Saevond','gameplay']}};
 const video={id:row.videoId,snippet:{...row.source,categoryId:'20',tags:['ARC Raiders','gameplay','@saevond']},status:{privacyStatus:'public'}};
 assert.doesNotThrow(()=>assertVideoMatchesCatalog(video,channelId,row));
 for(const tags of [['ARC Raiders','@saevond'],['ARC Raiders','gameplay','@saevond','extra'],['ARC Raiders','gameplay','Saevond','@saevond'],undefined]){
  assert.throws(()=>assertVideoMatchesCatalog({...video,snippet:{...video.snippet,tags}},channelId,row),/metadata changed/);
 }
 assert.throws(()=>assertVideoMatchesCatalog({...video,snippet:{...video.snippet,title:'New owner title'}},channelId,row),/metadata changed/);
 assert.throws(()=>assertVideoMatchesCatalog({...video,snippet:{...video.snippet,description:'New owner description'}},channelId,row),/metadata changed/);
 assert.throws(()=>assertVideoMatchesCatalog({...video,status:{privacyStatus:'private'}},channelId,row),/visibility changed/);
 const other='other-channel';
 assert.throws(()=>assertVideoMatchesCatalog({...video,snippet:{...video.snippet,channelId:other}},other,{...row,source:{...row.source,channelId:other}}),/metadata changed/);
});

test('Muse skips tag-only and whitespace-only writes on the target channel without using video quota',async()=>{
 const channelId='UC8C-RJ78JgAYHcNzptz2r7w';
 const row=item();
 row.source={...row.source,channelId,title:'ARC Raiders Gameplay Highlights',description:'X'.repeat(4990)};
 row.package={...row.package,titles:{search:[row.source.title],hybrid:[row.source.title]},thumbnails:[]};
 let writes=0,applied=0;
 const store={getSeoVideo:async()=>row,getSeoSyncState:async()=>({channelId}),
 markSeoAutoResult:async(_id,v)=>{row.autoResult=v;},markSeoApplied:async()=>{applied++;}};
 const youtube={ownedChannel:async()=>({id:channelId}),assertTargetChannel:async()=>{},
 getVideo:async()=>({snippet:{...row.source,categoryId:'20'},status:{privacyStatus:'public'}}),
 updateVideoSeo:async()=>{writes++;}};
 const publisher=createSeoPublisher({store,youtube,logger:{info(){},warn(){}}});
 const result=await publisher.publishVideo(row.videoId);
 assert.equal(result.state,'skipped');
 assert.match(result.reason,/No substantive title or description change/);
 assert.equal(writes,0);assert.equal(applied,0);
});


test('exhausted edit budget defers before any live YouTube metadata or identity request', async () => {
 const row=item();let reads=0,writes=0;
 const store={getSeoVideo:async()=>row,seoUpdatesToday:async()=>Number.MAX_SAFE_INTEGER,
  getSeoSyncState:async()=>({channelId:'channel-1'}),markSeoAutoResult:async()=>{writes++;}};
 const unexpected=async()=>{reads++;throw Error('budget must prevent this request');};
 const publisher=createSeoPublisher({store,youtube:{ownedChannel:unexpected,getVideo:unexpected,
  assertTargetChannel:unexpected,updateVideoSeo:unexpected},logger:{info(){},warn(){}}});
 const result=await publisher.publishVideo(row.videoId);
 assert.equal(result.state,'deferred');assert.equal(result.deferred,true);
 assert.equal(reads,0);assert.equal(writes,0);
});
test('local quota reserve denial stops publication batch without falsely declaring a provider quota block',async()=>{
 const row=item();let reads=0,attempts=0;
 const reserve=Object.assign(Error('Amaana general quota reserve reached'),{code:'AMAANA_LOCAL_QUOTA_RESERVE',status:429,localQuotaRetryAt:Date.now()+3600000});
 const store={getSeoVideo:async()=>{attempts++;return row;},getSeoSyncState:async()=>({channelId:'channel-1'}),
  listSeoAutoCandidates:async()=>[row,{...row,videoId:'abcdefghij2'}],markSeoAutoResult:async()=>{}};
 const youtube={ownedChannel:async()=>({id:'channel-1'}),getVideo:async()=>{reads++;throw reserve;},
  assertTargetChannel:async()=>assert.fail('must not reach identity assertion'),updateVideoSeo:async()=>assert.fail('must not write')};
 const publisher=createSeoPublisher({store,youtube,logger:{info(){},warn(){}}});
 const r=await publisher.publishPending(2);
 assert.equal(r.processed,1);assert.equal(r.localQuotaDeferred,true);assert.equal(r.quotaBlocked,false);
 assert.equal(r.localQuotaRetryAt,reserve.localQuotaRetryAt);assert.equal(reads,1);assert.equal(attempts,1);
});


test('local reserve denied at metadata write stops the batch without recording an applied edit',async()=>{
 const row=item();let attempts=0,writes=0,applied=0;
 const reserve=Object.assign(Error('Amaana general quota reserve reached'),{code:'AMAANA_LOCAL_QUOTA_RESERVE',status:429,localQuotaRetryAt:Date.now()+3600000});
 const store={getSeoVideo:async()=>{attempts++;return row;},getSeoSyncState:async()=>({channelId:'channel-1'}),
  listSeoAutoCandidates:async()=>[row,{...row,videoId:'abcdefghij2'}],markSeoAutoResult:async()=>{},markSeoApplied:async()=>{applied++;}};
 const youtube={ownedChannel:async()=>({id:'channel-1'}),getVideo:async()=>({id:row.videoId,snippet:{...row.source,categoryId:'20'},status:{privacyStatus:'public'}}),
  assertTargetChannel:async()=>{},updateVideoSeo:async()=>{writes++;throw reserve;},setThumbnail:async()=>assert.fail('must not write thumbnail')};
 const r=await createSeoPublisher({store,youtube,logger:{info(){},warn(){}}}).publishPending(2);
 assert.equal(r.processed,1);assert.equal(r.localQuotaDeferred,true);assert.equal(r.quotaBlocked,false);
 assert.equal(applied,0);assert.equal(writes,1);assert.equal(attempts,1);
});


test('SEO local general reserve denial pauses repeated live requests without persisting provider quota errors',async()=>{
 let reads=0,saves=0;
 const reserve=Object.assign(Error('Amaana general quota reserve reached'),{code:'AMAANA_LOCAL_QUOTA_RESERVE',status:429,localQuotaRetryAt:Date.now()+3600000});
 const worker=createSeoWorker({store:{getSeoSyncState:async()=>({channelId:'channel-1'}),saveSeoSyncState:async()=>{saves++;}},
 youtube:{isConnected:async()=>true,ownedChannel:async()=>{reads++;throw reserve;}},env:{},logger:{info(){},warn(){},error(){}}});
 await worker.run();await worker.run();await worker.run();
 assert.equal(reads,1);assert.equal(saves,0);assert.equal(worker.scheduleOfflineBacklog(),false);
});


test('description-only publication preserves live lossless creator normalization and rejects other drift',async()=>{
 const channelId='UC8C-RJ78JgAYHcNzptz2r7w';
 for(const liveTags of [['ARC Raiders','@saevond'],['@saevond']]){
  const row=item({status:'ready'});
  row.source={...row.source,channelId,title:'ARC Raiders extraction',
   description:'Here is a longer account of the session and some of our experiences during the evening.\\nARC Raiders extraction takes us through the northern sector with our squad before the final encounter.'.replace('\\n','\n'),
   tags:['ARC Raiders','Saevond']};
  row.package=require('../src/local-description-fallback').localDescriptionPackage(row.source);
  assert.ok(row.package);
  let written=null,applied=null;
  const store={getSeoVideo:async()=>row,getSeoSyncState:async()=>({channelId}),markSeoAutoResult:async()=>{},
    markSeoApplied:async(_id,r)=>{applied=r;},upsertSeoVideo:async()=>{}};
  const youtube={ownedChannel:async()=>({id:channelId}),assertTargetChannel:async()=>{},
    getVideo:async()=>({id:row.videoId,etag:'version',snippet:{...row.source,categoryId:'20',tags:liveTags},status:{privacyStatus:'public'}}),
    updateVideoSeo:async(id,_video,edit)=>{written=edit;return {id,snippet:{...edit,channelId}};}};
  await createSeoPublisher({store,youtube,logger:{info(){},warn(){}}}).publishVideo(row.videoId,[{...row.source,videoId:row.videoId}],{catalogComplete:true});
  if(liveTags.length===2){assert.ok(written);assert.deepEqual(written.tags,liveTags);assert.deepEqual(applied.tags,liveTags);assert.equal(written.description,row.package.description);}
  else{assert.equal(written,null);assert.equal(applied,null);}
 }
});
