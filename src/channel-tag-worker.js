'use strict';

const { ensureCreatorTag, youtubeTagCharacters, isYouTubeAuthorizationError } = require('./channel-tags');
const { youtubeQuotaDate, callYouTubeDataApi, getYouTubeDataApiQuotaBlock, isYouTubeQuotaError,
  recordYouTubeDataApiQuotaBlock } = require('./youtube-quota');

function boundedSetting(value, fallback, maximum) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? Math.min(number, maximum) : fallback;
}

function retryable(error) {
  const status = Number(error?.status || error?.response?.status || error?.code);
  return isYouTubeAuthorizationError(error) || isYouTubeQuotaError(error) ||
    Boolean(error?.youtubeDataApiQuotaBlock) || [408, 409, 412, 425, 429, 500, 502, 503, 504].includes(status) ||
    ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED', 'EPIPE'].includes(error?.code);
}

function createChannelTagWorker({ store, youtube, env = process.env, logger = console, now = Date.now } = {}) {
  if (!store || !youtube) throw new TypeError('Store and YouTube clients are required');
  const enabled = env.YOUTUBE_HANDLE_TAG_SYNC !== 'false' &&
    typeof youtube.updateVideoTags === 'function';
  const dailyLimit = boundedSetting(env.YOUTUBE_HANDLE_TAG_DAILY_LIMIT, 20, 100);
  const perRunLimit = Math.min(dailyLimit, boundedSetting(env.YOUTUBE_HANDLE_TAG_RUN_LIMIT, 5, 20));
  const authCooldownMs = 30 * 60 * 1000;
  const errorCooldownMs = 5 * 60 * 1000;
  const scheduleIntervalMs = 5 * 60 * 1000;
  let running = false;
  let scheduled = false;
  let lastRun = 0;
  let authBlockedUntil = 0;
  let localReserveUntil = 0;

  function deferLocalReserve(error) {
    if (error?.code !== 'AMAANA_LOCAL_QUOTA_RESERVE' || error.localQuotaLane ||
        !/^Amaana general quota reserve reached/.test(String(error.message || '')) ||
        !Number.isFinite(error.localQuotaRetryAt) || error.localQuotaRetryAt <= now()) return false;
    if (error.localQuotaRetryAt > localReserveUntil) {
      localReserveUntil = error.localQuotaRetryAt;
      logger.info?.('Creator tag sync deferred by local general reserve until ' + new Date(localReserveUntil).toISOString());
    }
    return true;
  }

  // A persisted current-day budget can only defer work, never authorize it.
  function dailyBudgetSpent(state) {
    const progress = state?.creatorTagSync;
    return progress?.channelId === 'UC8C-RJ78JgAYHcNzptz2r7w' &&
      progress.quotaDate === youtubeQuotaDate(now()) &&
      Number.isSafeInteger(progress.writesToday) && progress.writesToday >= dailyLimit;
  }

  function freshState(channelId) {
    return {
      channelId, cursor: null, pendingIds: [], nextPageToken: null, complete: false,
      quotaDate: null, writesToday: 0, scanned: 0, tagged: 0, skipped: 0,
      failures: [], blockedUntil: null, lastError: null, checkedAt: null
    };
  }

  async function run(channel, syncState = {}) {
    if (!enabled || running) return { state: syncState, disabled: !enabled, busy: running };
    if (now() < localReserveUntil) return { state: syncState, blocked: true, localQuotaDeferred: true, localQuotaRetryAt: new Date(localReserveUntil).toISOString() };
    if (dailyBudgetSpent(syncState)) return { state: syncState, blocked: true, reason: 'daily_write_budget', writes: 0, tagged: 0 };
    running = true;
    const rootState = syncState || {};
    let progress = rootState.creatorTagSync;
    let writesThisRun = 0;
    let scannedThisRun = 0;
    let taggedThisRun = 0;
    let blocked = false;
    let authorizationRequired = false;

    const persist = async () => {
      if (!progress) progress = freshState(channel?.id || 'unknown');
      progress.checkedAt = new Date(now()).toISOString();
      rootState.creatorTagSync = progress;
      if (typeof store.saveCreatorTagSyncState === 'function') {
        await store.saveCreatorTagSyncState(progress);
      } else {
        await store.saveSeoSyncState(rootState);
      }
    };
    const fail = async (videoId, error) => {
      if (deferLocalReserve(error)) {
        blocked = true;
        if (progress && channel?.id === progress.channelId) await persist();
        return;
      }
      if (!progress) progress = freshState(channel?.id || 'unknown');
      const detail = String(error?.message || 'YouTube tag update failed').slice(0, 240);
      progress.lastError = { at: new Date(now()).toISOString(), videoId: videoId || null, message: detail };
      progress.failures = [...(progress.failures || []),
        { at: progress.lastError.at, videoId: videoId || null, message: detail }].slice(-100);
      const quotaBlock = error?.youtubeDataApiQuotaBlock ||
        (isYouTubeQuotaError(error) ? await recordYouTubeDataApiQuotaBlock(store, error, now()) : null);
      if (quotaBlock?.persistenceError) {
        logger.warn?.('Creator tag quota pause could not be persisted: ' +
          String(quotaBlock.persistenceError.message || quotaBlock.persistenceError).slice(0, 200));
      }
      if (quotaBlock) {
        progress.blockedUntil = new Date(quotaBlock.blockedUntil).toISOString();
        blocked = true;
        logger.warn?.('Creator tag sync paused until ' + progress.blockedUntil + ' after YouTube Data API quota limit');
      } else if (isYouTubeAuthorizationError(error)) {
        progress.blockedUntil = new Date(now() + authCooldownMs).toISOString();
        authorizationRequired = true;
        blocked = true;
        logger.warn?.('Creator tag sync paused: YouTube authorization must be reconnected (' + detail + ')');
      } else if (retryable(error) || !videoId) {
        progress.blockedUntil = new Date(now() + errorCooldownMs).toISOString();
        blocked = true;
        logger.warn?.('Creator tag sync paused for retry: ' + detail);
      } else {
        logger.warn?.('Creator tag sync skipped ' + (videoId || 'page') + ': ' + detail);
      }
      await persist();
    };

    try {
      const quotaBlock = await getYouTubeDataApiQuotaBlock(store, now());
      if (quotaBlock) {
        return { state: rootState, blocked: true,
          quotaBlockedUntil: new Date(quotaBlock.blockedUntil).toISOString() };
      }
      const owner = channel || await callYouTubeDataApi(store, () => youtube.ownedChannel(), now());
      if (!owner?.id || !owner?.uploads) throw new Error('YouTube channel uploads playlist is unavailable');
      if (!progress || progress.channelId !== owner.id) progress = freshState(owner.id);
      await callYouTubeDataApi(store, () => youtube.assertTargetChannel(owner.id), now());
      if (progress.lastError && isYouTubeAuthorizationError(progress.lastError)) {
        progress.lastError = null;
        progress.blockedUntil = null;
      }

      const today = youtubeQuotaDate(now());
      if (progress.quotaDate !== today) {
        progress.quotaDate = today;
        progress.writesToday = 0;
      }
      if (Date.parse(progress.blockedUntil || '') > now()) {
        rootState.creatorTagSync = progress;
        return { state: rootState, blocked: true,
          authorizationRequired: Boolean(progress.lastError && isYouTubeAuthorizationError(progress.lastError)) };
      }
      if (progress.complete && progress.pendingIds.length === 0) {
        await syncActiveBroadcasts(owner, progress, persist, fail, () => writesThisRun,
          (count) => { writesThisRun = count; }, perRunLimit, dailyLimit,
          () => { taggedThisRun += 1; });
        await persist();
        return { state: rootState, complete: true, blocked, authorizationRequired,
          writes: writesThisRun, tagged: taggedThisRun };
      }

      await syncActiveBroadcasts(owner, progress, persist, fail, () => writesThisRun,
        (count) => { writesThisRun = count; }, perRunLimit, dailyLimit,
        () => { taggedThisRun += 1; });
      if (blocked || writesThisRun >= perRunLimit || progress.writesToday >= dailyLimit) {
        await persist();
        return { state: rootState, blocked, authorizationRequired, writes: writesThisRun, tagged: taggedThisRun };
      }

      if (!progress.pendingIds?.length) {
        const page = await callYouTubeDataApi(store, () => youtube.uploadsPage(owner.uploads, progress.cursor || undefined), now());
        progress.pendingIds = (page.ids || []).slice();
        progress.nextPageToken = page.nextPageToken || null;
        if (!progress.pendingIds.length) {
          progress.cursor = progress.nextPageToken;
          progress.nextPageToken = null;
          progress.complete = !progress.cursor;
          await persist();
          return { state: rootState, complete: progress.complete, writes: writesThisRun, tagged: taggedThisRun };
        }
        await persist();
      }

      const ids = progress.pendingIds.slice(0, 50);
      const videos = await callYouTubeDataApi(store, () => youtube.videoMetadata(ids), now());
      const byId = new Map((videos || []).map((item) => [item.id, item]));
      for (const id of ids) {
        if (writesThisRun >= perRunLimit || progress.writesToday >= dailyLimit) break;
        const item = byId.get(id);
        if (!item?.snippet) {
          progress.pendingIds = progress.pendingIds.filter((pendingId) => pendingId !== id);
          progress.scanned += 1;
          progress.skipped += 1;
          scannedThisRun += 1;
          await persist();
          continue;
        }
        if (item.snippet.channelId !== owner.id ||
            !['public', 'private', 'unlisted'].includes(item.status?.privacyStatus)) {
          progress.pendingIds = progress.pendingIds.filter((pendingId) => pendingId !== id);
          progress.scanned += 1;
          progress.skipped += 1;
          scannedThisRun += 1;
          await persist();
          continue;
        }

        const currentTags = Array.isArray(item.snippet.tags) ? item.snippet.tags : [];
        let targetTags;
        try {
          targetTags = ensureCreatorTag(currentTags, { trimOverflow: true });
        } catch (error) {
          progress.pendingIds = progress.pendingIds.filter((pendingId) => pendingId !== id);
          progress.scanned += 1;
          progress.skipped += 1;
          scannedThisRun += 1;
          await fail(id, error);
          if (blocked) break;
          await persist();
          continue;
        }
        progress.pendingIds = progress.pendingIds.filter((pendingId) => pendingId !== id);
        progress.scanned += 1;
        scannedThisRun += 1;
        if (JSON.stringify(targetTags) === JSON.stringify(currentTags)) {
          await persist();
          continue;
        }
        if (youtubeTagCharacters(targetTags) > 500) {
          progress.skipped += 1;
          await fail(id, new Error('Tag update exceeds YouTube’s 500-character tag limit'));
          if (blocked) break;
          continue;
        }

        progress.pendingIds.unshift(id);
        progress.writesToday += 1;
        writesThisRun += 1;
        await persist();
        try {
          await callYouTubeDataApi(store, () => youtube.updateVideoTags(item, owner.id), now());
          progress.pendingIds = progress.pendingIds.filter((pendingId) => pendingId !== id);
          progress.tagged += 1;
          taggedThisRun += 1;
          progress.lastError = null;
          await persist();
        } catch (error) {
          await fail(id, error);
          break;
        }
      }

      if (!progress.pendingIds.length) {
        progress.cursor = progress.nextPageToken;
        progress.nextPageToken = null;
        progress.complete = !progress.cursor;
      }
      await persist();
      if (scannedThisRun || taggedThisRun) {
        logger.info?.('Creator tag sync: scanned=' + scannedThisRun + '; tagged=' + taggedThisRun +
          '; dailyWrites=' + progress.writesToday + '/' + dailyLimit + '; complete=' + progress.complete);
      }
      return { state: rootState, complete: progress.complete, blocked, authorizationRequired,
        writes: writesThisRun, tagged: taggedThisRun };
    } catch (error) {
      await fail(null, error);
      return { state: rootState, blocked, authorizationRequired,
        writes: writesThisRun, tagged: taggedThisRun };
    } finally {
      running = false;
    }
  }

  async function syncActiveBroadcasts(owner, progress, persist, fail, getWrites, setWrites,
    runLimit, dayLimit, onTagged) {
    if (getWrites() >= runLimit || progress.writesToday >= dayLimit ||
        typeof youtube.listOwnedBroadcasts !== 'function') return;
    let broadcasts;
    try {
      broadcasts = await callYouTubeDataApi(store, () => youtube.listOwnedBroadcasts(), now());
    } catch (error) {
      await fail(null, error);
      return;
    }
    const activeIds = [...new Set((broadcasts || [])
      .filter((broadcast) => broadcast.snippet?.channelId === owner.id &&
        ['created', 'ready', 'testing', 'live'].includes(broadcast.status?.lifeCycleStatus) &&
        ['public', 'private', 'unlisted'].includes(broadcast.status?.privacyStatus))
      .map((broadcast) => broadcast.id)
      .filter((id) => /^[A-Za-z0-9_-]{11}$/.test(String(id || ''))))];
    if (!activeIds.length) return;
    for (let offset = 0; offset < activeIds.length; offset += 50) {
      if (getWrites() >= runLimit || progress.writesToday >= dayLimit) break;
      let videos;
      try {
        videos = await callYouTubeDataApi(store, () => youtube.videoMetadata(activeIds.slice(offset, offset + 50)), now());
      } catch (error) {
        await fail(null, error);
        return;
      }
      for (const video of videos || []) {
        if (getWrites() >= runLimit || progress.writesToday >= dayLimit) break;
        if (video.snippet?.channelId !== owner.id ||
            !['public', 'private', 'unlisted'].includes(video.status?.privacyStatus)) continue;
        const currentTags = Array.isArray(video.snippet.tags) ? video.snippet.tags : [];
        const targetTags = ensureCreatorTag(currentTags, { trimOverflow: true });
        if (JSON.stringify(targetTags) === JSON.stringify(currentTags)) continue;
        progress.writesToday += 1;
        setWrites(getWrites() + 1);
        await persist();
        try {
          await callYouTubeDataApi(store, () => youtube.updateVideoTags(video, owner.id), now());
          progress.tagged += 1;
          onTagged();
          progress.lastError = null;
          await persist();
        } catch (error) {
          await fail(video.id, error);
          return;
        }
      }
    }
  }

  function schedule(force = false) {
    if (!enabled || running || scheduled || now() < Math.max(authBlockedUntil, localReserveUntil) ||
        !force && now() - lastRun < scheduleIntervalMs) return;
    scheduled = true;
    setImmediate(async () => {
      scheduled = false;
      lastRun = now();
      try {
        if (await getYouTubeDataApiQuotaBlock(store, now())) return;
        if (typeof youtube.isConnected === 'function' && !await youtube.isConnected()) return;
        const state = typeof store.getSeoSyncState === 'function' ? await store.getSeoSyncState() : {};
        if (dailyBudgetSpent(state)) return;
        const owner = await callYouTubeDataApi(store, () => youtube.ownedChannel(), now());
        const result = await run(owner, state);
        if (result.authorizationRequired) authBlockedUntil = now() + authCooldownMs;
      } catch (error) {
        if (deferLocalReserve(error)) return;
        if (isYouTubeAuthorizationError(error)) {
          authBlockedUntil = now() + authCooldownMs;
          logger.warn?.('Creator tag sync paused; reconnect YouTube in the owner dashboard');
        } else {
          logger.warn?.('Creator tag sync failed: ' + String(error?.message || error).slice(0, 240));
        }
      }
    });
  }

  function resumeAfterYouTubeReconnect() {
    authBlockedUntil = 0;
    schedule(true);
  }

  return { enabled, dailyLimit, perRunLimit, run, schedule, resumeAfterYouTubeReconnect };
}

module.exports = { createChannelTagWorker };
