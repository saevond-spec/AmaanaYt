'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const {
  createTwitchHighlightDiscovery,
  selectCommunityHighlights,
  scanIntervalForVod,
  RECENT_VOD_LIMIT,
  RECENT_VOD_MAX_PAGES
} = require('../src/twitch-highlight-discovery');

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

function makeVod(id = '1001', overrides = {}) {
  return {
    id,
    type: 'archive',
    user_id: 'broadcaster-1',
    user_name: 'AmaanaYT',
    user_login: 'amaanayt',
    title: 'Ranked gaming session',
    duration: '2h',
    created_at: '2026-10-18T12:00:00.000Z',
    ...overrides
  };
}

function makeClip(id, offset, duration = 20, views = 1, overrides = {}) {
  return {
    id,
    video_id: '1001',
    broadcaster_id: 'broadcaster-1',
    game_id: '509658',
    vod_offset: offset,
    duration,
    view_count: views,
    title: `Moment ${id}`,
    created_at: '2026-10-18T14:00:00.000Z',
    ...overrides
  };
}

function harness({ vods = [makeVod()], clipsByVod = {}, initialDrafts = [], initialState = null, liveBroadcast = null, video = null,
  liveCaptureIntervalMs = 3 * MINUTE, liveCaptureDurationSeconds = 60,
  liveClips = [],
  startAt = Date.parse('2026-10-18T15:00:00.000Z'),
  now = () => startAt, getVodError, listError, clipErrorByVod = {}, onClipsRead,
  targetDurationSeconds = 15, visualGameplayVerificationAvailable = true } = {}) {
  let clock = startAt;
  let persistedState = initialState ? structuredClone(initialState) : null;
  const drafts = [...initialDrafts];
  const enqueued = [];
  const enqueuedClips = [];
  const calls = { vodList: 0, vodGet: 0, clipList: 0, stateSaves: 0,
    liveLookups: 0, liveClipCreates: [], liveCommunityClipLookups: 0 };
  const liveClipRequests = new Map();
  let liveClipNumber = 0;
  const visualScreeningAvailable = typeof visualGameplayVerificationAvailable === 'function'
    ? visualGameplayVerificationAvailable : () => visualGameplayVerificationAvailable;
  const twitch = {
    async listRecentArchivedVods(options) {
      calls.vodList += 1;
      calls.vodListOptions = options;
      if (listError) throw listError;
      return vods;
    },
    async getVod(id) {
      calls.vodGet += 1;
      if (getVodError) throw getVodError;
      return vods.find((vod) => String(vod.id) === String(id)) || makeVod(String(id));
    },
    async listClipsForVod(vod) {
      calls.clipList += 1;
      onClipsRead?.(vod);
      if (clipErrorByVod[String(vod.id)]) throw clipErrorByVod[String(vod.id)];
      return typeof clipsByVod[String(vod.id)] === 'function'
        ? clipsByVod[String(vod.id)]()
        : clipsByVod[String(vod.id)] || [];
    },
    async getLiveBroadcast() {
      calls.liveLookups += 1;
      return typeof liveBroadcast === 'function' ? liveBroadcast() : liveBroadcast;
    },
    async listRecentLiveClips() {
      calls.liveCommunityClipLookups += 1;
      return liveClips;
    },
    async createClipFromVod(request) {
      calls.liveClipCreates.push(request);
      const clip = {
        id: 'live-clip-' + (++liveClipNumber),
        broadcasterId: '1001',
        editorId: '1001'
      };
      liveClipRequests.set(clip.id, request);
      return clip;
    },
    async waitForClipDownload({ clipId }) {
      return { landscape_download_url: 'fixture://' + clipId };
    },
    async downloadClip(_url, destination) {
      await fs.writeFile(destination, 'fixture');
    },
    async getClip(clipId) {
      const request = liveClipRequests.get(clipId);
      return {
        id: clipId, video_id: String(request.vodId),
        broadcaster_id: '1001', game_id: '509658',
        vod_offset: request.vodOffset - request.duration,
        duration: request.duration, view_count: 0,
        title: 'Verified live gameplay', created_at: new Date(clock).toISOString()
      };
    }
  };
  const store = {
    async listDrafts() { return drafts.slice(); },
    async addDraft(draft) {
      if (drafts.some((existing) => existing.id === draft.id)) throw new Error('duplicate draft id');
      drafts.push(draft);
      return draft;
    },
    async getTwitchHighlightDiscoveryState() { return persistedState; },
    async saveTwitchHighlightDiscoveryState(state) {
      calls.stateSaves += 1;
      persistedState = structuredClone(state);
    }
  };
  const loggedInfo = [];
  const logger = { info(message) { loggedInfo.push(String(message)); }, warn() {}, error() {} };
  const discovery = createTwitchHighlightDiscovery({
    twitch, store, video, enqueueBatch: (id) => enqueued.push(id),
    enqueueClip: (id) => enqueuedClips.push(id), logger,
    idFactory: (() => { let id = 0; return () => `batch-${++id}`; })(), now,
    scanIntervalMs: 15 * MINUTE, targetDurationSeconds,
    liveCaptureIntervalMs, liveCaptureDurationSeconds,
    visualGameplayVerificationAvailable: visualScreeningAvailable
  });
  return {
    discovery, twitch, store, drafts, enqueued, enqueuedClips, calls, loggedInfo,
    get state() { return persistedState; },
    setNow(value) { clock = value; startAt = value; },
    getNow() { return clock; }
  };
}

function formatTwitchDuration(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);
  return (hours ? hours + 'h' : '') + (minutes ? minutes + 'm' : '') + seconds + 's';
}

function makeLiveBroadcast(clock, streamStartedAt) {
  const elapsed = Math.floor((clock - streamStartedAt) / 1000);
  return {
    user: { id: '1001' },
    stream: {
      id: '7777', user_id: '1001', user_name: 'AmaanaYT',
      user_login: 'amaanayt', title: 'Ranked gaming session', game_id: '509658',
      game_name: 'Test Game', started_at: new Date(streamStartedAt).toISOString()
    },
    vod: {
      id: '9001', stream_id: '7777', user_id: '1001', type: 'archive',
      title: 'Ranked gaming session', created_at: new Date(streamStartedAt).toISOString(),
      duration: formatTwitchDuration(elapsed)
    }
  };
}

test('selects linked, in-range, game-category clips with exact target duration and no overlaps', () => {
  const vod = makeVod();
  const clips = [
    makeClip('top', 100, 20, 100),
    makeClip('overlap', 105, 20, 99),
    makeClip('earlier', 5, 30, 50),
    makeClip('backfill', 200, 15, 10),
    makeClip('wrong-vod', 300, 20, 10000, { video_id: '9999' }),
    makeClip('wrong-channel', 400, 20, 10000, { broadcaster_id: 'other' }),
    makeClip('unlinked', null, 20, 10000, { video_id: '' }),
    makeClip('no-offset', null, 20, 10000),
    makeClip('negative', -2, 20, 10000),
    makeClip('too-short', 500, 4.9, 10000),
    makeClip('too-long', 600, 60.1, 10000),
    makeClip('beyond-vod', 7190, 20, 10000)
  ];

  const result = selectCommunityHighlights(clips, vod, { targetDurationSeconds: 65 });
  assert.deepEqual(result.evidence.map((item) => item.clipId), ['earlier', 'top', 'backfill']);
  assert.deepEqual(result.highlights.map((item) => item.startSeconds), [5, 100, 200]);
  assert.match(result.highlights[1].reason, /Twitch game category 509658/);
  assert.equal(result.highlights[0].score > 0, true);
});

test('enforces the requested segment cap and backfills lower ranked non-overlapping clips', () => {
  const vod = makeVod();
  const clips = [
    ...Array.from({ length: 8 }, (_, index) => makeClip(`clip-${index}`, index * 100, 20, 100 - index)),
    makeClip('lower-ranked', 1000, 15, 1)
  ];
  const result = selectCommunityHighlights(clips, vod, { limit: 5, targetDurationSeconds: 100 });
  assert.equal(result.highlights.length, 5);
  assert.deepEqual(result.evidence.map((item) => item.clipId), ['clip-0', 'clip-1', 'clip-2', 'clip-6', 'clip-7']);
  assert.equal(selectCommunityHighlights(clips, vod, { limit: 100, targetDurationSeconds: 100 }).highlights.length, 5);
});

test('keeps WzBot test titles out of 12-minute gameplay selection', () => {
  const clips = [
    makeClip('ranked-gameplay', 100, 20, 1, { title: 'Ranked clutch' }),
    makeClip('wzbot-test', 200, 20, 100000, { title: 'WzBot CLIP | Test (by saevond)' })
  ];
  const result = selectCommunityHighlights(clips, makeVod(), { targetDurationSeconds: 20 });
  assert.deepEqual(result.evidence.map((item) => item.clipId), ['ranked-gameplay']);
  assert.deepEqual(result.highlights.map((item) => item.startSeconds), [100]);
});

test('returns no candidate when Twitch has not linked community clips to the VOD yet', () => {
  const result = selectCommunityHighlights([
    makeClip('live-clip', 200, 20, 500, { video_id: '', vod_offset: null })
  ], makeVod());
  assert.deepEqual(result.highlights, []);
  assert.deepEqual(result.evidence, []);
  assert.equal(result.rejectionReason, 'no_game_category_clips');
});

test('rejects invalid archive duration rather than guessing a timestamp boundary', () => {
  assert.throws(() => selectCommunityHighlights([], makeVod('1001', { duration: 'unknown' })), /invalid VOD duration/);
});

test('holds Twitch VOD work when opt-in visual gameplay screening is disabled', async () => {
  const vod = makeVod();
  const h = harness({ vods: [vod], visualGameplayVerificationAvailable: false,
    clipsByVod: { [vod.id]: [makeClip('candidate', 300, 30, 20)] } });
  const result = await h.discovery.run();

  assert.equal(result.visualScreeningUnavailable, 1);
  assert.equal(result.queued, 0);
  assert.equal(h.calls.clipList, 0);
  assert.equal(h.drafts.length, 0);
  assert.equal(h.state.lastScannedAt[vod.id], undefined);
});

test('screening recovery clears stale VOD scan cooldowns and resumes discovery immediately', async () => {
  const vod = makeVod();
  let screeningAvailable = false;
  const h = harness({ vods: [vod], visualGameplayVerificationAvailable: () => screeningAvailable,
    initialState: { lastScannedAt: { [vod.id]: '2026-10-18T14:59:00.000Z' }, liveSessions: {} },
    clipsByVod: { [vod.id]: [makeClip('candidate', 300, 30, 20)] } });

  const paused = await h.discovery.run();
  assert.equal(paused.visualScreeningUnavailable, 1);
  assert.equal(h.state.visualGameplayScreeningAvailable, false);
  assert.equal(h.state.lastScannedAt[vod.id], undefined);
  assert.equal(h.calls.clipList, 0);

  screeningAvailable = true;
  const resumed = await h.discovery.run();
  assert.equal(resumed.queued, 1);
  assert.equal(h.calls.clipList, 1);
  assert.equal(h.drafts.length, 1);
  assert.equal(h.drafts[0].vodId, vod.id);
});

test('manual fight and rare-loot markers queue private review drafts without visual AI', async () => {
  let h;
  const clock = Date.parse('2026-10-18T15:00:00.000Z');
  const streamStartedAt = clock - 60 * MINUTE;
  h = harness({ startAt: clock,
    liveBroadcast: () => makeLiveBroadcast(h.getNow(), streamStartedAt),
    visualGameplayVerificationAvailable: false });

  const marked = await h.discovery.markLiveMoment('rare_loot');
  assert.equal(marked.status, 'marked');
  assert.equal(marked.marker.eventType, 'rare_loot');
  assert.equal(marked.marker.startSeconds, 60 * 60 - 15);
  assert.equal(marked.marker.endSeconds, 60 * 60 + 25);
  assert.equal(marked.marker.duration, 40);
  assert.equal(marked.marker.vodReady, true);
  assert.equal(h.drafts.length, 0);

  h.setNow(clock + 30 * 1000);
  const result = await h.discovery.runLive();
  assert.equal(result.manualMarkersQueued, 1);
  assert.equal(result.status, 'manual_markers_queued');
  assert.equal(h.drafts.length, 1);
  assert.equal(h.drafts[0].id, marked.marker.draftId);
  assert.equal(h.drafts[0].sourceType, 'twitch_vod');
  assert.equal(h.drafts[0].discoverySource, 'twitch_manual_marker');
  assert.equal(h.drafts[0].eventType, 'rare_loot');
  assert.equal(h.drafts[0].startSeconds, marked.marker.startSeconds);
  assert.equal(h.drafts[0].endSeconds, marked.marker.endSeconds);
  assert.equal(h.drafts[0].duration, 40);
  assert.equal(h.drafts[0].autoPublishEligible, false);
  assert.match(h.drafts[0].reason, /No vidIQ or visual-AI scan was used/);
  assert.deepEqual(h.enqueuedClips, [marked.marker.draftId]);
  assert.equal(h.calls.liveCommunityClipLookups, 0);
  assert.equal(h.calls.liveClipCreates.length, 0);

  const repeated = await h.discovery.runLive();
  assert.equal(repeated.manualMarkersQueued || 0, 0);
  assert.equal(h.drafts.length, 1);
  assert.deepEqual(h.enqueuedClips, [marked.marker.draftId]);
});

test('rejects unsupported manual event labels and refuses markers when no Twitch stream is live', async () => {
  const notLive = harness({ liveBroadcast: null });
  assert.equal((await notLive.discovery.markLiveMoment('fight')).status, 'not_live');
  await assert.rejects(() => notLive.discovery.markLiveMoment('headshot'), /Choose fight or rare_loot/);
});

test('automatically marks verified fight and rare-loot frames and queues private drafts without a tap', async () => {
  let clock = Date.parse('2026-10-18T15:00:00.000Z');
  const streamStartedAt = clock - 60 * MINUTE;
  const video = {
    async inspectMedia() { return { durationSeconds: 60, width: 1280, height: 720 }; },
    async verifyGameplay() {
      return {
        verified: true, totalFrames: 5, activeGameplayFrames: 5, confidence: 0.95,
        gameName: 'Apex Legends', model: 'fixture', provider: 'gemini',
        eventTypes: ['fight', 'rare_loot'],
        eventEvidence: { fight: 'Apex KILL LEADER banner is visible in the gameplay HUD.', rare_loot: 'Rare-tier pickup label.' },
        eventMarkers: [
          { eventType: 'fight', frameIndex: 2, offsetSeconds: 30, confidence: 0.91,
            evidence: 'Apex KILL LEADER banner is visible in the gameplay HUD.' },
          { eventType: 'rare_loot', frameIndex: 4, offsetSeconds: 48, confidence: 0.94,
            evidence: 'Rare-tier label appears on the pickup.' }
        ]
      };
    }
  };
  const h = harness({
    liveBroadcast: () => makeLiveBroadcast(clock, streamStartedAt),
    video, startAt: clock, now: () => clock
  });

  const result = await h.discovery.runLive();
  const markers = h.drafts.filter((draft) => draft.discoverySource === 'twitch_auto_marker');
  assert.equal(result.captureAccepted, true);
  assert.equal(result.automaticMarkersDetected, 2);
  assert.equal(result.automaticMarkersQueued, 2);
  assert.equal(markers.length, 2);
  assert.deepEqual(markers.map((draft) => draft.eventType).sort(), ['fight', 'rare_loot']);
  assert.ok(markers.every((draft) => draft.status === 'clip_queued' && draft.publicationStatus === 'pending'));
  assert.ok(markers.every((draft) => draft.liveCapture === true && draft.visualGameplayVerification.verified === true));
  assert.ok(markers.every((draft) => draft.autoPublishEligible === false));
  assert.match(markers.find((draft) => draft.eventType === 'fight').title, /Kill Leader/);
  assert.ok(markers.every((draft) => draft.eventMarker && draft.eventMarker.sourceClipId));
  assert.deepEqual(h.enqueuedClips, markers.map((draft) => draft.id));
  assert.equal(h.calls.liveClipCreates.length, 1);

  const repeated = await h.discovery.runLive();
  assert.equal(repeated.automaticMarkersQueued || 0, 0);
  assert.equal(h.drafts.filter((draft) => draft.discoverySource === 'twitch_auto_marker').length, 2);
  const scanLogs = h.loggedInfo.filter((message) => message.includes('"event":"twitch_live_scan"'))
    .map((message) => JSON.parse(message));
  assert.equal(scanLogs.length, 2);
  assert.equal(scanLogs[0].automaticMarkersQueued, 2);
  assert.equal(scanLogs[0].live, true);
  assert.equal(scanLogs[0].visionProvider, 'gemini');
  assert.equal('streamId' in scanLogs[0], false);
  assert.equal('title' in scanLogs[0], false);
});

test('recovers a Twitch marker when the archived VOD appears only after the stream ends', async () => {
  let clock = Date.parse('2026-10-18T15:00:00.000Z');
  const streamStartedAt = clock - 60 * MINUTE;
  let isLive = true;
  const broadcast = makeLiveBroadcast(clock, streamStartedAt);
  broadcast.vod = null;
  const archivedVod = makeVod('9001', { user_id: '1001', stream_id: '7777' });
  const h = harness({
    vods: [archivedVod],
    liveBroadcast: () => isLive ? broadcast : null,
    startAt: clock,
    now: () => clock,
    visualGameplayVerificationAvailable: false
  });

  const marked = await h.discovery.markLiveMoment('fight');
  assert.equal(marked.status, 'marked');
  assert.equal(marked.marker.vodReady, false);
  clock += 30 * 1000;
  h.setNow(clock);
  await h.discovery.runLive();
  assert.equal(h.drafts.length, 0);

  isLive = false;
  const result = await h.discovery.runLive();
  assert.equal(result.manualMarkersQueued, 1);
  assert.equal(h.drafts.length, 1);
  assert.equal(h.drafts[0].vodId, archivedVod.id);
  assert.equal(h.drafts[0].eventType, 'fight');
  assert.deepEqual(h.enqueuedClips, [marked.marker.draftId]);
});

test('creates one private-pipeline batch from Amaana-discovered Twitch clip evidence', async () => {
  const vod = makeVod();
  const clips = Array.from({ length: 20 }, (_, index) =>
    makeClip(`community-${index + 1}`, index * 120, 45, 100 - index));
  const h = harness({ vods: [vod], targetDurationSeconds: 720,
    clipsByVod: { [vod.id]: clips } });
  const result = await h.discovery.run();
  assert.equal(result.queued, 1);
  assert.equal(result.scanned, 1);
  assert.equal(h.drafts.length, 1);
  assert.equal(h.drafts[0].discoverySource, 'twitch_clips_api');
  assert.equal(h.drafts[0].sourceType, 'twitch_highlight_batch');
  assert.equal(h.drafts[0].sourceChannel, 'AmaanaYT');
  assert.equal(h.drafts[0].sourceClipEvidence.length, 16);
  assert.equal(h.drafts[0].targetHighlightDurationSeconds, 720);
  assert.equal(h.drafts[0].highlights.reduce((sum, item) => sum + item.duration, 0), 720);
  assert.equal(h.drafts[0].shortCandidateIndexes.length, 2);
  assert.deepEqual(h.enqueued, ['batch-1']);
  assert.equal(h.calls.vodListOptions.first, RECENT_VOD_LIMIT);
  assert.equal(h.calls.vodListOptions.maxPages, RECENT_VOD_MAX_PAGES);
});

test('does not queue a 12-minute batch when the robust quality floor leaves only weak footage', async () => {
  const vod = makeVod();
  const uniqueHighStarts = [1350, 1440, 1530, 1620, 1710, 1800, 1890, 1980, 2070, 2160, 2250];
  const highStarts = Array.from({ length: 25 }, (_value, index) => uniqueHighStarts[index % uniqueHighStarts.length]);
  const clips = [
    ...Array.from({ length: 15 }, (_, index) => makeClip('low-' + index, index * 90, 60, 0)),
    ...highStarts.map((start, index) => makeClip('high-' + index, start, 60, 10000))
  ];
  const h = harness({ vods: [vod], targetDurationSeconds: 720,
    clipsByVod: { [vod.id]: clips } });

  const result = await h.discovery.scanVod(vod);

  assert.equal(result.status, 'insufficient_quality_gameplay');
  assert.equal(result.availableGameplaySeconds, 660);
  assert.ok(result.unfilteredGameplaySeconds >= 720);
  assert.equal(result.qualityCalibration.method, 'per_vod_median_mad_capped_at_p90');
  assert.equal(h.drafts.length, 0);
  assert.deepEqual(h.enqueued, []);
});

test('skips a live broadcast titled Test before community clip intake or capture', async () => {
  const clock = Date.parse('2026-10-18T15:00:00.000Z');
  const streamStartedAt = clock - 60 * MINUTE;
  const broadcast = makeLiveBroadcast(clock, streamStartedAt);
  broadcast.stream.title = 'Test';
  broadcast.vod.title = 'Test';
  const video = {
    async inspectMedia() { return { durationSeconds: 60, width: 1280, height: 720 }; },
    async verifyGameplay() {
      return { verified: true, totalFrames: 5, activeGameplayFrames: 5, confidence: 0.95 };
    }
  };
  const h = harness({ liveBroadcast: broadcast, video, startAt: clock, liveClips: [
    makeClip('should-not-queue', 360, 30, 100, { broadcaster_id: '1001' })
  ] });

  const result = await h.discovery.runLive();

  assert.equal(result.status, 'test_stream_skipped');
  assert.equal(result.captureAttempted, false);
  assert.equal(h.calls.liveCommunityClipLookups, 0);
  assert.equal(h.calls.liveClipCreates.length, 0);
  assert.equal(h.drafts.length, 0);
  assert.deepEqual(h.enqueuedClips, []);
});

test('captures and screens live segments, then queues the 12-minute review batch before stream end', async () => {
  let clock = Date.parse('2026-10-18T15:00:00.000Z');
  const streamStartedAt = clock - 60 * MINUTE;
  const video = {
    async inspectMedia() { return { durationSeconds: 60, width: 1280, height: 720 }; },
    async verifyGameplay() {
      return { verified: true, totalFrames: 5, activeGameplayFrames: 5,
        confidence: 0.95, gameName: 'Test Game', model: 'fixture',
        eventTypes: ['fight', 'rare_loot'], eventEvidence: { fight: 'combat', rare_loot: 'rare item label' } };
    }
  };
  const h = harness({
    liveBroadcast: () => makeLiveBroadcast(clock, streamStartedAt),
    video, startAt: clock, now: () => clock, targetDurationSeconds: 720
  });

  const first = await h.discovery.runLive();
  assert.equal(first.captureAccepted, true);
  assert.equal(first.batchesQueued, 0);
  assert.equal(h.state.liveSessions['7777'].candidates.length, 1);
  assert.deepEqual(h.state.liveSessions['7777'].candidates[0].clip.visualGameplayVerification.eventTypes,
    ['fight', 'rare_loot']);

  let finalResult = first;
  for (let index = 1; index < 12; index += 1) {
    clock += 3 * MINUTE;
    h.setNow(clock);
    finalResult = await h.discovery.runLive();
  }
  assert.equal(finalResult.captureAccepted, true);
  assert.equal(finalResult.batchesQueued, 1);
  assert.equal(h.drafts.length, 3);
  const batch = h.drafts.find((draft) =>
    draft.sourceType === 'twitch_highlight_batch' && draft.discoverySource === 'twitch_live_capture');
  const liveShorts = h.drafts.filter((draft) =>
    draft.sourceType === 'twitch_vod' && draft.discoverySource === 'twitch_live_capture');
  assert.equal(batch.discoverySource, 'twitch_live_capture');
  assert.equal(batch.streamId, '7777');
  assert.equal(batch.targetHighlightDurationSeconds, 720);
  assert.equal(batch.highlights.reduce((sum, item) => sum + item.duration, 0), 720);
  assert.equal(batch.twitchClips.length, 12);
  assert.deepEqual(batch.shortCandidateIndexes, []);
  assert.ok(batch.twitchClips.every((clip) =>
    clip.liveCapture === true && clip.requestProofVersion === 1 &&
    clip.requestedVodId === '9001'));
  assert.deepEqual(h.enqueued, [batch.id]);
  assert.equal(liveShorts.length, 2);
  assert.equal(h.enqueuedClips.length, 2);
  assert.ok(liveShorts.every((draft) =>
    draft.status === 'clip_queued' && draft.liveCapture === true &&
    draft.visualGameplayVerification.verified === true));
  assert.equal(h.calls.liveClipCreates.length, 12);
  assert.ok(h.calls.liveClipCreates.every((request, index, requests) =>
    index === 0 || request.vodOffset - requests[index - 1].vodOffset === 180));

  await h.discovery.runLive();
  assert.equal(h.calls.liveClipCreates.length, 12);
  assert.equal(h.drafts.length, 3);
});

test('queues a WizeBot-style clip during a live stream before Twitch links its VOD offset', async () => {
  const clock = Date.parse('2026-10-18T15:00:00.000Z');
  const streamStartedAt = clock - 60 * MINUTE;
  const broadcast = makeLiveBroadcast(clock, streamStartedAt);
  broadcast.vod = null;
  const h = harness({
    liveBroadcast: broadcast,
    liveClips: [makeClip('LuckyTallPhoneRitzMitz-FmiVE7c8LdMuQo6o', null, 30, 0, {
      broadcaster_id: '1001', video_id: '', vod_offset: null,
      created_at: new Date(clock - MINUTE).toISOString(), title: 'Ranked clutch'
    })],
    startAt: clock,
    now: () => clock,
    video: { async verifyGameplay() {}, async inspectMedia() {} }
  });

  const result = await h.discovery.runLive();
  assert.equal(result.live, true);
  assert.equal(result.communityClipsChecked, 1);
  assert.equal(result.communityClipsQueued, 1);
  assert.equal(result.status, 'active_vod_not_ready');
  assert.equal(h.drafts.length, 1);
  assert.equal(h.drafts[0].discoverySource, 'twitch_community_clip');
  assert.equal(h.drafts[0].twitchClipId, 'LuckyTallPhoneRitzMitz-FmiVE7c8LdMuQo6o');
  assert.equal(h.drafts[0].vodId, null);
  assert.deepEqual(h.enqueuedClips, [h.drafts[0].id]);

  await h.discovery.runLive();
  assert.equal(h.drafts.length, 1);
  assert.equal(h.enqueuedClips.length, 1);
});

test('does not keep or queue a live Twitch clip that fails visual gameplay review', async () => {
  let clock = Date.parse('2026-10-18T15:00:00.000Z');
  const streamStartedAt = clock - 60 * MINUTE;
  const h = harness({
    liveBroadcast: () => makeLiveBroadcast(clock, streamStartedAt),
    video: {
      async inspectMedia() { return { durationSeconds: 60, width: 1280, height: 720 }; },
      async verifyGameplay() {
        return { verified: false, totalFrames: 5, activeGameplayFrames: 1,
          confidence: 0.4, gameName: 'Test Game', model: 'fixture' };
      }
    },
    startAt: clock, now: () => clock, targetDurationSeconds: 60
  });

  const result = await h.discovery.runLive();
  assert.equal(result.gameplayRejected, 1);
  assert.equal(h.state.liveSessions['7777'].candidates.length, 0);
  assert.equal(h.drafts.length, 0);
  assert.deepEqual(h.enqueued, []);
  assert.deepEqual(h.enqueuedClips, []);
});

test('rejects live gameplay results above the valid frame or confidence ceiling', async () => {
  const clock = Date.parse('2026-10-18T15:00:00.000Z');
  const streamStartedAt = clock - 60 * MINUTE;
  const h = harness({
    liveBroadcast: () => makeLiveBroadcast(clock, streamStartedAt),
    video: {
      async inspectMedia() { return { durationSeconds: 60, width: 1280, height: 720 }; },
      async verifyGameplay() {
        return { verified: true, totalFrames: 5, activeGameplayFrames: 6,
          confidence: 1.01, gameName: 'Test Game', model: 'fixture' };
      }
    },
    startAt: clock, now: () => clock, targetDurationSeconds: 60
  });

  const result = await h.discovery.runLive();
  assert.equal(result.gameplayRejected, 1);
  assert.equal(h.state.liveSessions['7777'].candidates.length, 0);
  assert.equal(h.drafts.length, 0);
  assert.deepEqual(h.enqueuedClips, []);
});

test('flushes leftover verified live captures into a private Short draft when the stream ends', async () => {
  let clock = Date.parse('2026-10-18T15:00:00.000Z');
  const streamStartedAt = clock - 60 * MINUTE;
  let isLive = true;
  const h = harness({
    liveBroadcast: () => isLive ? makeLiveBroadcast(clock, streamStartedAt) : null,
    video: {
      async inspectMedia() { return { durationSeconds: 60, width: 1280, height: 720 }; },
      async verifyGameplay() {
        return { verified: true, totalFrames: 5, activeGameplayFrames: 5,
          confidence: 0.95, gameName: 'Test Game', model: 'fixture' };
      }
    },
    startAt: clock, now: () => clock, targetDurationSeconds: 720
  });
  await h.discovery.runLive();
  clock += 3 * MINUTE;
  h.setNow(clock);
  await h.discovery.runLive();
  assert.equal(h.drafts.length, 0);

  const restarted = createTwitchHighlightDiscovery({
    twitch: h.twitch,
    store: h.store,
    video: {
      async inspectMedia() { return { durationSeconds: 60, width: 1280, height: 720 }; },
      async verifyGameplay() {
        return { verified: true, totalFrames: 5, activeGameplayFrames: 5,
          confidence: 0.95, gameName: 'Test Game', model: 'fixture' };
      }
    },
    enqueueBatch: (id) => h.enqueued.push(id),
    enqueueClip: (id) => h.enqueuedClips.push(id),
    logger: { info() {}, error() {} },
    now: () => clock,
    targetDurationSeconds: 720,
    visualGameplayVerificationAvailable: () => true
  });
  isLive = false;
  const result = await restarted.runLive();

  assert.equal(result.status, 'not_live');
  assert.equal(result.liveShortsQueued, 1);
  assert.equal(h.drafts.length, 1);
  assert.equal(h.drafts[0].sourceType, 'twitch_vod');
  assert.equal(h.drafts[0].liveCapture, true);
  assert.deepEqual(h.enqueuedClips, [h.drafts[0].id]);
});

test('prunes drained ended live sessions instead of serializing empty records forever', async () => {
  const h = harness({
    liveBroadcast: null,
    initialState: { liveSessions: {
      'stream-old-a': { streamId: 'stream-old-a', candidates: [], shortCandidates: [], lastSeenAt: '2026-10-01T00:00:00Z' },
      'stream-old-b': { streamId: 'stream-old-b', candidates: [], shortCandidates: [], lastSeenAt: '2026-10-02T00:00:00Z' }
    } }
  });
  const result = await h.discovery.runLive();
  assert.equal(result.status, 'not_live');
  assert.equal(result.liveSessionsPruned, 2);
  assert.deepEqual(h.state.liveSessions, {});
});

test('keeps an ended live session intact when the final Short flush cannot be queued', async () => {
  const shortCandidates = Array.from({ length: 5 }, (_, index) => ({
    clip: { id: 'final-' + index, visualGameplayVerification: {
      verified: true, totalFrames: 5, activeGameplayFrames: 5, confidence: 0.95
    } },
    gameId: '509658', startSeconds: index * 60, duration: 60, viewCount: 0,
    title: 'Verified gameplay ' + index, createdAt: `2026-10-02T00:0${index}:00Z`
  }));
  const h = harness({
    liveBroadcast: null,
    initialState: { liveSessions: { 'stream-ended': {
      streamId: 'stream-ended', streamUserId: 'broadcaster-1', vodId: '1001',
      sourceChannel: 'AmaanaYT', streamTitle: 'Ranked gaming session',
      candidates: [], shortCandidates, lastSeenAt: '2026-10-02T00:00:00Z'
    } } }
  });
  h.store.addDraft = async () => { throw new Error('database temporarily unavailable'); };
  await h.discovery.runLive();
  assert.deepEqual(h.state.liveSessions['stream-ended'].shortCandidates, shortCandidates);
  assert.equal(h.state.liveSessions['stream-ended'].candidates.length, 0);
});

test('does not create Twitch clips for a live stream when visual gameplay screening is disabled', async () => {
  const h = harness({ liveBroadcast: makeLiveBroadcast(Date.now(), Date.now() - 60 * MINUTE),
    visualGameplayVerificationAvailable: false });
  const result = await h.discovery.runLive();

  assert.equal(result.status, 'visual_gameplay_screening_disabled');
  assert.equal(h.calls.liveLookups, 0);
  assert.equal(h.calls.liveClipCreates.length, 0);
});

test('ignores active streams and non-archive entries even if a provider returns them', async () => {
  const archive = makeVod();
  const live = makeVod('1002', { type: 'live' });
  const h = harness({ vods: [live, archive], clipsByVod: { [archive.id]: [makeClip('one', 10, 15, 1)] } });
  const result = await h.discovery.run();
  assert.equal(result.scanned, 1);
  assert.equal(h.calls.clipList, 1);
  assert.equal(h.drafts[0].vodId, archive.id);
});

test('saves an empty scan and retries after Twitch’s delayed VOD offset becomes available', async () => {
  const vod = makeVod();
  const clips = [];
  const h = harness({ vods: [vod], clipsByVod: { [vod.id]: () => clips } });
  const first = await h.discovery.run();
  assert.equal(first.noCandidates, 1);
  assert.equal(h.drafts.length, 0);
  assert.equal(h.state.lastScannedAt[vod.id], new Date(h.getNow()).toISOString());

  h.setNow(h.getNow() + 14 * MINUTE);
  const throttled = await h.discovery.run();
  assert.equal(throttled.throttled, 1);
  assert.equal(h.calls.clipList, 1);

  clips.push(makeClip('late-linked-clip', 123, 20, 6));
  h.setNow(h.getNow() + 1 * MINUTE);
  const retried = await h.discovery.run();
  assert.equal(retried.queued, 1);
  assert.equal(h.drafts[0].sourceClipEvidence[0].clipId, 'late-linked-clip');
});

test('restores scan throttles from persistent storage after a worker restart', async () => {
  const vod = makeVod();
  const h = harness({ vods: [vod] });
  await h.discovery.run();
  h.setNow(h.getNow() + 5 * MINUTE);
  const restarted = createTwitchHighlightDiscovery({
    twitch: h.twitch,
    store: h.store,
    enqueueBatch: (id) => h.enqueued.push(id),
    logger: { info() {}, error() {} },
    now: h.getNow,
    scanIntervalMs: 15 * MINUTE,
    targetDurationSeconds: 15
  });
  const result = await restarted.run();
  assert.equal(result.throttled, 1);
  assert.equal(h.calls.clipList, 1);
});

test('does not duplicate a batch already created for the VOD', async () => {
  const vod = makeVod();
  const existing = { id: 'existing', sourceType: 'twitch_highlight_batch', vodId: vod.id, targetHighlightDurationSeconds: 15 };
  const h = harness({ vods: [vod], initialDrafts: [existing] });
  const result = await h.discovery.run();
  assert.equal(result.alreadyExists, 1);
  assert.equal(h.calls.clipList, 0);
  assert.deepEqual(h.enqueued, []);
});

test('legacy short Twitch drafts do not block a replacement that supersedes them', async () => {
  const vod = makeVod();
  const legacy = { id: 'legacy', sourceType: 'twitch_highlight_batch', vodId: vod.id,
    duration: 119.6, status: 'awaiting_owner_approval' };
  const clips = [makeClip('replacement-clip', 300, 15, 30)];
  const h = harness({ vods: [vod], initialDrafts: [legacy], clipsByVod: { [vod.id]: clips } });
  const result = await h.discovery.run();

  assert.equal(result.queued, 1);
  assert.equal(h.drafts.length, 2);
  assert.equal(h.drafts[0], legacy);
  assert.equal(h.drafts[1].targetHighlightDurationSeconds, 15);
  assert.equal(h.drafts[1].supersedesDraftId, 'legacy');
  assert.equal(h.enqueued.length, 1);
});

test('continues scanning other VODs after one Twitch request fails', async () => {
  const first = makeVod('1001');
  const second = makeVod('1002');
  const h = harness({
    vods: [first, second],
    clipsByVod: { [second.id]: [makeClip('second-clip', 50, 15, 2, { video_id: second.id })] },
    clipErrorByVod: { [first.id]: new Error('temporary Twitch API issue') }
  });
  const result = await h.discovery.run();
  assert.equal(result.errors, 1);
  assert.equal(result.queued, 1);
  assert.equal(h.drafts[0].vodId, second.id);
  assert.equal(h.state.lastScannedAt[first.id], undefined);
});

test('manual and scheduled archive discovery skip a placeholder Test VOD before reading clips', async () => {
  const vod = makeVod('1001', { user_id: '1001', title: 'Test' });
  const h = harness({ vods: [vod], clipsByVod: { [vod.id]: [makeClip('not-gameplay', 360, 30, 100)] } });

  const manual = await h.discovery.scanVod(vod);
  assert.equal(manual.status, 'test_stream_skipped');
  assert.equal(h.calls.clipList, 0);
  assert.equal(h.drafts.length, 0);
  assert.deepEqual(h.enqueued, []);
  assert.deepEqual(h.enqueuedClips, []);

  const scheduledHarness = harness({ vods: [vod] });
  const scheduled = await scheduledHarness.discovery.run();
  assert.equal(scheduled.testStreamsSkipped, 1);
  assert.equal(scheduledHarness.calls.clipList, 0);
  assert.equal(scheduledHarness.drafts.length, 0);
});

test('manual VOD scans resolve the ID through Amaana’s own broadcaster authorization', async () => {
  const vod = makeVod('1001', { user_id: '1001' });
  const h = harness({ vods: [vod], clipsByVod: { [vod.id]: [makeClip('manual-clip', 360, 30, 8,
    { broadcaster_id: '1001' })] } });
  const result = await h.discovery.scanVod(vod.id);
  assert.equal(result.status, 'queued');
  assert.equal(result.communityClipsQueued, 1);
  assert.equal(h.calls.vodGet, 1);
  assert.equal(h.calls.clipList, 1);
  const batch = h.drafts.find((draft) => draft.sourceType === 'twitch_highlight_batch');
  assert.equal(batch.sourceClipEvidence[0].clipId, 'manual-clip');
});

test('manual VOD scan queues clip screening even when footage is too short for the full highlight', async () => {
  const vod = makeVod('1001', { user_id: '1001' });
  const h = harness({
    vods: [vod],
    clipsByVod: { [vod.id]: [makeClip('short-manual-clip', 360, 30, 8,
      { broadcaster_id: '1001' })] },
    targetDurationSeconds: 15 * 60
  });
  const result = await h.discovery.scanVod(vod.id);
  assert.equal(result.status, 'insufficient_gameplay_duration');
  assert.equal(result.communityClipsQueued, 1);
  assert.equal(result.batch, undefined);
  assert.equal(h.drafts.length, 1);
  assert.equal(h.drafts[0].discoverySource, 'twitch_community_clip');
  assert.deepEqual(h.enqueuedClips, [h.drafts[0].id]);
});

test('manual scan fails closed when the authorized VOD lookup fails', async () => {
  const h = harness({ getVodError: Object.assign(new Error('not the connected broadcaster'), { status: 403 }) });
  await assert.rejects(h.discovery.scanVod('1001'), /not the connected broadcaster/);
  assert.equal(h.calls.clipList, 0);
  assert.equal(h.drafts.length, 0);
});

test('simultaneous scans for one VOD share a single Twitch clip lookup', async () => {
  const vod = makeVod();
  let release;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const h = harness({ vods: [vod], clipsByVod: { [vod.id]: async () => {
    started();
    await gate;
    return [makeClip('concurrent-clip', 600, 25, 3)];
  } } });
  const first = h.discovery.scanVod(vod);
  await startedPromise;
  const second = await h.discovery.scanVod(vod);
  assert.equal(second.status, 'already_scanning');
  release();
  assert.equal((await first).status, 'queued');
  assert.equal(h.calls.clipList, 1);
  assert.equal(h.drafts.length, 1);
});

test('overlapping scheduled runs do not start a second VOD inventory request', async () => {
  let release;
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const vod = makeVod();
  const h = harness({ vods: [vod] });
  const original = h.twitch.listRecentArchivedVods;
  h.twitch.listRecentArchivedVods = async (...args) => {
    started();
    await gate;
    return original(...args);
  };
  const first = h.discovery.run();
  await startedPromise;
  assert.deepEqual(await h.discovery.run(), { skipped: 'already_running' });
  release();
  await first;
  assert.equal(h.calls.vodList, 1);
});

test('scanner records a broken Twitch inventory without throwing out of the timer callback', async () => {
  const h = harness({ listError: new Error('Twitch unavailable') });
  const result = await h.discovery.run();
  assert.equal(result.errors, 0);
  assert.equal(h.discovery.status().lastRunError, 'Twitch unavailable');
  assert.ok(h.discovery.status().lastRunAt);
});

test('does not call Twitch Helix while the Amaana Twitch connection is disconnected', async () => {
  const h = harness();
  h.twitch.isConnected = async () => false;
  const result = await h.discovery.run();
  assert.equal(result.notConnected, true);
  assert.equal(h.calls.vodList, 0);
  assert.equal(h.calls.clipList, 0);
});

test('five-year daily rescan projection stays bounded for old VODs', async () => {
  const vod = makeVod('1001', { created_at: '2019-12-20T00:00:00.000Z' });
  const startAt = Date.parse('2020-01-01T00:00:00.000Z');
  const h = harness({ vods: [vod], startAt });
  const numberOfDays = 365 * 5 + 1;
  for (let day = 0; day < numberOfDays; day += 1) {
    h.setNow(startAt + day * DAY);
    await h.discovery.run();
  }
  assert.equal(h.calls.clipList, numberOfDays);
  assert.equal(h.drafts.length, 0);
  assert.equal(scanIntervalForVod(vod, startAt + numberOfDays * DAY), DAY);
});



test('existing owned long batch does not suppress independent Shorts; cap, throttle and duplicate checks stay intact',async()=>{
 const vod=makeVod('1001',{user_id:'123',stream_id:'456'});
 const existing={id:'batch',sourceType:'twitch_highlight_batch',vodId:vod.id,targetHighlightDurationSeconds:15};
 const clips=[makeClip('independent',300,20,30,{broadcaster_id:'123'})];
 const h=harness({vods:[vod],initialDrafts:[existing],clipsByVod:{[vod.id]:clips}});
 const first=await h.discovery.run();
 assert.equal(first.alreadyExists,1);assert.equal(first.clipsChecked,1);assert.equal(first.communityClipsQueued,1);
 assert.equal(h.enqueued.length,0);assert.equal(h.enqueuedClips.length,1);
 h.setNow(h.getNow()+5*MINUTE);
 assert.equal((await h.discovery.run()).throttled,1);
 assert.equal(h.calls.clipList,1);
 h.setNow(h.getNow()+15*MINUTE);
 assert.equal((await h.discovery.run()).communityClipsQueued,0);
 assert.equal(h.enqueuedClips.length,1);
 const cap=Array.from({length:20},(_,i)=>({id:'draft-'+i,sourceType:'twitch_vod',discoverySource:'twitch_community_clip',streamId:'456',vodId:'1001'}));
 const full=harness({vods:[vod],initialDrafts:[existing,...cap],clipsByVod:{[vod.id]:clips}});
 assert.equal((await full.discovery.run()).alreadyExists,1);assert.equal(full.calls.clipList,0);
});
test('creator-excluded archive cannot reopen through direct or scheduled scans',async()=>{
 const vod=makeVod('1001',{user_id:'123',stream_id:'456'});
 const h=harness({vods:[vod],initialDrafts:[{id:'excluded',vodId:'1001',status:'excluded_by_owner'}],clipsByVod:{[vod.id]:[makeClip('never',300,20,30,{broadcaster_id:'123'})]}});
 assert.equal((await h.discovery.run()).ownerExcluded,1);
 assert.equal((await h.discovery.scanVod(vod)).status,'owner_excluded');
 assert.equal(h.calls.clipList,0);assert.equal(h.enqueuedClips.length,0);assert.equal(h.enqueued.length,0);
});


test('empty offline heartbeats verify stream without redundant persistence',async()=>{
 const h=harness({liveBroadcast:null,initialState:{lastScannedAt:{},liveSessions:{}},
  video:{verifyGameplay:async()=>({}),inspectMedia:async()=>({})}});
 assert.equal((await h.discovery.runLive()).status,'not_live');
 assert.equal((await h.discovery.runLive()).status,'not_live');
 assert.equal(h.calls.liveLookups,2);
 assert.equal(h.calls.stateSaves,0);
});
