const { normalizeSource, normalizeContext, generatePackage, createModelCircuitBreaker,
  selectVidIQPromptRows } = require('./seo-package');
const { analyzeVideo } = require('./video-analysis');
const { providerPermissionPause, quotaCooldown } = require('./seo-reliability');
const { LOCAL_PREFLIGHT_VERSION, localMetadataPreflight } = require('./seo-local-preflight');
const { localMetadataDraft } = require('./seo-local-draft');
const { createSeoPublisher } = require('./seo-publish');
const { auditPublishedMetadata } = require('./seo-publication-readback');
const { isYouTubeAuthorizationError } = require('./channel-tags');
const { runYoutubeSearchAutopilot, isYoutubeAnalyticsApiDisabledError } = require('./youtube-search-autopilot');
const { runYoutubeQualityAutopilot } = require('./youtube-quality-autopilot');
const { isYouTubeQuotaError, youtubeQuotaRetryAt, getYouTubeDataApiQuotaBlock,
  recordYouTubeDataApiQuotaBlock, callYouTubeDataApi } = require('./youtube-quota');

const VIDIQ_OWNER_REVIEW_REASON = 'The selected title adds a new VidIQ-informed phrase; owner review is required before applying market-led metadata';

function normalizedPhrase(value) {
  return String(value || '').normalize('NFKC').toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function containsExactPhrase(text, phrase) {
  const haystack = ` ${normalizedPhrase(text)} `;
  const needle = ` ${normalizedPhrase(phrase)} `;
  return needle.length > 2 && haystack.includes(needle);
}

function addVidIQReviewGate(generated, evidence) {
  const promptRows = selectVidIQPromptRows(evidence?.rows);
  if (!generated || !promptRows.length) return generated;
  const selectedTitle = String(evidence.sourceTitle || '').length > 70
    ? generated.titles?.search?.[0] || generated.titles?.hybrid?.[0]
    : generated.titles?.hybrid?.[0] || generated.titles?.search?.[0];
  const generatedDescription = typeof generated.description === 'string'
    ? generated.description : [generated.hook, ...(generated.paragraphs || []), ...(generated.hashtags || [])]
      .filter((value) => typeof value === 'string').join('\n');
  const publishableFields = [selectedTitle, generatedDescription,
    ...(generated.tags || []), ...(generated.hashtags || [])].filter((value) => typeof value === 'string');
  let usedNewMarketPhrase = false;
  const rows = promptRows.map((row) => {
    const supported = row.sourceOwnerTokenOverlap === true;
    // Keep fields separate so a phrase split across two independent tags cannot
    // be recorded as if it appeared in the metadata that the publisher applies.
    const used = supported && publishableFields.some((field) => containsExactPhrase(field, row.keyword));
    // A phrase may be supported by the description or owner notes but still be
    // a new search promise when promoted into the title. Only that selected,
    // actually publishable title triggers review; unused alternatives do not.
    const usedInSelectedTitle = supported && containsExactPhrase(selectedTitle, row.keyword);
    const newTitlePhrase = usedInSelectedTitle &&
      !containsExactPhrase(evidence.sourceTitle, row.keyword) &&
      !containsExactPhrase(evidence.ownerPrimaryKeyword, row.keyword);
    if (newTitlePhrase) usedNewMarketPhrase = true;
    return { ...row, usedForPackaging: used };
  });
  const missingEvidence = Array.isArray(generated.missingEvidence) ? generated.missingEvidence : [];
  const nextMissingEvidence = usedNewMarketPhrase
    ? [...new Set([...missingEvidence, VIDIQ_OWNER_REVIEW_REASON])] : missingEvidence;
  return { ...generated, missingEvidence: nextMissingEvidence, evidence: { ...(generated.evidence || {}),
    vidiqObservedAt: evidence.observedAt || null,
    vidiqQuery: evidence.query || null,
    vidiqRows: rows,
    vidiqPolicy: usedNewMarketPhrase ? 'directional_estimate_new_phrase_owner_review_required'
      : 'directional_estimate_never_a_fact_or_forecast' } };
}

function seoGenerationRunLimit(remaining, autoPublishEnabled, catalogScanIncomplete) {
  const available = Math.max(0, Math.floor(Number(remaining) || 0));
  if (!autoPublishEnabled) return available;
  return Math.min(available, catalogScanIncomplete ? 1 : 8);
}

function createSeoWorker({ store, youtube, env = process.env, logger = console, sleep,
  generate = generatePackage, analyze = analyzeVideo, market = null, vidiqMarket = null, playlistAuto = null,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout, setImmediateFn = setImmediate }) {
  const collectiveSeoTasks = require('./collective-seo-tasks').createCollectiveSeoTasks();
  let running = false;
  let scheduled = false;
  let rerunRequested = false;
  let lastRun = 0;
  let analyticsStartupRecheckPending = true;
  let youtubeAuthBlockedUntil = 0;
  let localGeneralBlockedUntil = 0;
  const descriptionRejections=require('./local-description-fallback').createDescriptionRejectionCache();
  let catalogScanIncomplete = false;
  let lastDiagnostic = null;
  // Explicit, bounded owner-content review; shares the existing analysis slot and provider cooldown.
  let reviewedTarget = null;
  let nextTargetReviewAt = 0;
  let nextDirectLensCheckAt = 0;
  function needsGameplayHighlightRefresh(cached, source) {
    return Boolean(cached?.analysis && typeof cached.analysis === 'object' &&
      !Object.hasOwn(cached.analysis, 'gameplayHighlights') &&
      source?.channelId === 'UC8C-RJ78JgAYHcNzptz2r7w' && source?.privacyStatus === 'public' &&
      Number.isFinite(source.durationSeconds) && source.durationSeconds >= 5 && source.durationSeconds <= 1200 &&
      typeof store.saveGameplayHighlightRefresh === 'function');
  }
  function reportTargetReview(videoId, analysis) {
    if (!analysis || !analysis.model || typeof analysis.summary !== 'string') return false;
    logger.info?.(JSON.stringify({ event: 'amaana_youtube_content_review', videoId,
      model: analysis.model, source: 'youtube_video_analysis',
      summary: analysis.summary.slice(0, 1000),
      visualContext: String(analysis.visualContext || '').slice(0, 700),
      moments: (Array.isArray(analysis.moments) ? analysis.moments : []).slice(0, 8)
        .map(m => ({time: String(m.time || '').slice(0, 12), detail: String(m.detail || '').slice(0, 180), approximate: true})),
      approximateGameplayHighlightCount: Array.isArray(analysis.gameplayHighlights) ? analysis.gameplayHighlights.length : null,
      gameplayHighlightModel: analysis.gameplayHighlightRefresh?.model || (Array.isArray(analysis.gameplayHighlights) ? analysis.model : null),
      clipTimestampsVerified: false, rendered: false }));
    reviewedTarget = videoId;
    return true;
  }
  let legacyTagRecoveryChecked = false;
  let quotaResumeTimer = null;
  let quotaResumeAt = 0;
  let quotaResumeGeneration = 0;
  const DAILY_QUOTA_RESUME_GRACE_MS = 60 * 1000;
  const configuredLimit = Number(env.SEO_DAILY_LIMIT);
  const dailyLimit = Number.isSafeInteger(configuredLimit) && configuredLimit >= 1 ? configuredLimit : 200;
  const configuredAnalysisBatch = Number(env.SEO_ANALYSIS_BATCH_SIZE);
  const analysisBatchSize = Number.isSafeInteger(configuredAnalysisBatch) && configuredAnalysisBatch >= 1
    ? Math.min(50, configuredAnalysisBatch) : 20;
  const configuredCatalogPages = Number(env.SEO_CATALOG_PAGES_PER_RUN);
  const catalogPagesPerRun = Number.isSafeInteger(configuredCatalogPages) && configuredCatalogPages >= 1
    ? Math.min(20, configuredCatalogPages) : 20;
  const configuredScanMinutes = Number(env.SEO_SCAN_INTERVAL_MINUTES);
  const recentScanIntervalMs = (Number.isSafeInteger(configuredScanMinutes) && configuredScanMinutes >= 5
    ? Math.min(60, configuredScanMinutes) : 15) * 60 * 1000;
  const circuitBreaker = createModelCircuitBreaker();
  const analysisCircuitBreaker = createModelCircuitBreaker();
  const configuredAiIntervalMs = Number(env.SEO_AI_MIN_INTERVAL_MS);
  // Gemini limits vary by model and project; default to a cautious 5 requests per minute.
  const aiRequestIntervalMs = Number.isSafeInteger(configuredAiIntervalMs) && configuredAiIntervalMs >= 0
    ? Math.min(60 * 1000, configuredAiIntervalMs) : 12 * 1000;
  let lastAiRequestStartedAt = 0;
  async function beforeAiRequest() {
    const now = Date.now();
    const remaining = aiRequestIntervalMs - (now - lastAiRequestStartedAt);
    if (lastAiRequestStartedAt && remaining > 0) {
      if (sleep) await sleep(remaining);
      else await new Promise((resolve) => setTimeout(resolve, remaining));
    }
    lastAiRequestStartedAt = Date.now();
  }
  const analysisEnabled = env.ENABLE_VIDEO_ANALYSIS === 'true';
  const VIDEO_ANALYSIS_FAILURE_RETRY_MS = 24 * 60 * 60 * 1000;
  const seoUsesGemini = (env.SEO_AI_BASE_URL || '').startsWith('https://generativelanguage.googleapis.com/');
  const configuredAnalysisApiKey = env.VIDEO_ANALYSIS_API_KEY || (seoUsesGemini ? env.SEO_AI_API_KEY : null);
  const analysisSharesSeoQuota = Boolean(seoUsesGemini && configuredAnalysisApiKey &&
    configuredAnalysisApiKey === env.SEO_AI_API_KEY);
  const autoPublishEnabled = env.SEO_AUTO_PUBLISH === 'true' &&
    typeof store.listSeoAutoCandidates === 'function' && typeof youtube.updateVideoSeo === 'function';
  const publisher = autoPublishEnabled ? createSeoPublisher({ store, youtube, logger }) : null;

  async function videoAnalysis(job, state, { skipFootage = false } = {}) {
    if (!analysisEnabled) return null;
    const id = job.videoId;
    if (job.source.privacyStatus !== 'public') {
      logger.info?.(`analysis_skipped ${id}: video is not public`);
      return null;
    }
    try {
      const cached = await store.getVideoAnalysis(id);
      const refreshGameplay = job.ownerContentReview === true && job.refreshGameplayEvidence === true &&
        needsGameplayHighlightRefresh(cached, job.source);
      if (cached?.analysis && !refreshGameplay) {
        logger.info?.(`analysis_skipped ${id}: cached`);
        return cached.analysis;
      }
      if (skipFootage) {
        logger.info?.('Local SEO preflight avoided footage request ' + id + ': substantial owner notes');
        return null;
      }
      if (typeof store.getVideoAnalysisFailure === 'function') {
        const failure = await store.getVideoAnalysisFailure(id);
        if (Date.parse(failure?.retryAfter || '') > Date.now()) return null;
      }
      if (Date.parse(state.videoAnalysisBlockedUntil) > Date.now()) {
        logger.info?.(`analysis_skipped ${id}: provider cooling down`);
        return null;
      }
      const gemini = (env.SEO_AI_BASE_URL || '').startsWith('https://generativelanguage.googleapis.com/');
      const apiKey = env.VIDEO_ANALYSIS_API_KEY || (gemini ? env.SEO_AI_API_KEY : null);
      if (!apiKey) {
        logger.info?.(`analysis_skipped ${id}: configure a Gemini video analysis key`);
        return null;
      }
      const model = env.VIDEO_ANALYSIS_MODEL || (gemini ? env.SEO_AI_MODEL : 'gemini-3.8-flash');
      logger.info?.(`analysis_started ${id}`);
      const analysis = await analyze(`https://www.youtube.com/watch?v=${id}`, {
        apiKey, model, durationSeconds: job.source.durationSeconds,
        fallbackModels: [env.SEO_AI_FALLBACK_MODEL || 'gemini-3.5-flash-lite',
          env.SEO_AI_SECONDARY_MODEL || 'gemini-3.1-flash-lite',
          env.SEO_AI_FINAL_MODEL || 'gemini-3.8-flash'],
        timeoutMs: env.VIDEO_ANALYSIS_TIMEOUT_MS, circuitBreaker: analysisCircuitBreaker,
        beforeRequest: beforeAiRequest,
        ...(sleep ? { sleep } : {})
      });
      // Enrich only the existing owner-review record; retain the original SEO analysis and timestamps.
      let savedAnalysis = analysis;
      if (refreshGameplay) {
        savedAnalysis = await store.saveGameplayHighlightRefresh(id, analysis, analysis.model);
        if (!savedAnalysis) return null;
        logger.info?.(JSON.stringify({event:'amaana_lens_gameplay_refresh',videoId:id,
          highlights:savedAnalysis.gameplayHighlights.length,sourcePlatform:'youtube',sourceMediaVerified:false,publication:false}));
      } else {
        await store.saveVideoAnalysis(id, analysis, analysis.model);
      }
      logger.info?.(`analysis_completed ${id}: model=${analysis.model}`);
      if (state.videoAnalysisBlockedUntil || state.consecutiveAnalysis503s) {
        state.videoAnalysisBlockedUntil = null;
        state.consecutiveAnalysis503s = 0;
        state.videoAnalysisProviderError = null;
        await store.saveSeoSyncState(state);
      }
      return savedAnalysis;
    } catch (error) {
      const providerDetail = [error.providerCode, error.providerMessage].filter(Boolean).join(': ');
      logger.warn?.(`analysis_failed ${id}: ${error.status ? 'HTTP ' + error.status : error.message}` +
        (providerDetail ? ` (${providerDetail})` : ''));
      if ([429, 503].includes(error.status)) {
        state.consecutiveAnalysis503s = error.status === 503 ? (state.consecutiveAnalysis503s || 0) + 1 : 0;
        const pauseMs = error.status === 429
          ? quotaCooldown(error)
          : Math.min(120, 15 * 2 ** state.consecutiveAnalysis503s) * 60 * 1000;
        state.videoAnalysisBlockedUntil = new Date(Date.now() + pauseMs).toISOString();
        await store.saveSeoSyncState(state);
      } else if (([400, 401, 403, 404].includes(Number(error.status)) ||
          error.name === 'TimeoutError' || error.name === 'AbortError' || error.code === 'ETIMEDOUT') &&
          typeof store.markVideoAnalysisFailure === 'function') {
        // Do not repeatedly spend an analysis slot on a stalled video.
        // Preserve the normal provider permission and global quota handling.
        const timedOut = error.name === 'TimeoutError' || error.name === 'AbortError' || error.code === 'ETIMEDOUT';
        const retryAfter = new Date(Date.now() + (timedOut ? 6 * 60 * 60 * 1000 : VIDEO_ANALYSIS_FAILURE_RETRY_MS)).toISOString();
        await store.markVideoAnalysisFailure(id, {
          status: timedOut ? 408 : Number(error.status),
          providerCode: timedOut ? 'ANALYSIS_TIMEOUT' : error.providerCode || '',
          message: timedOut ? 'Video analysis request timed out' : error.providerMessage || error.message,
          retryAfter
        }).catch((saveError) => logger.error?.('Failed to persist video-analysis failure for ' + id +
          ': ' + saveError.message));
      }
      const permissionPause = providerPermissionPause(error);
      if (permissionPause) {
        state.videoAnalysisBlockedUntil = new Date(Math.max(
          Date.parse(state.videoAnalysisBlockedUntil || '') || 0, Date.now() + permissionPause)).toISOString();
        state.videoAnalysisProviderError = 'Video analysis provider returned HTTP ' + Number(error.status);
        await store.saveSeoSyncState(state);
      }
      if (error.status === 429 && analysisSharesSeoQuota) {
        // Both calls spend against the same Gemini project/key; don't issue a second request in this run.
        error.sharedProviderRateLimit = true;
        throw error;
      }
      return null; // Metadata-only generation still runs after analysis fails.
    }
  }

  async function catalogPage(channel, cursor) {
    const page = await callYouTubeDataApi(store, () => youtube.uploadsPage(channel.uploads, cursor));
    const videos = await callYouTubeDataApi(store, () => youtube.videoMetadata(page.ids));
    for (const item of videos) {
      if (item.snippet?.channelId === channel.id) await store.upsertSeoVideo(item.id, normalizeSource(item));
    }
    if(typeof store.recordGrowthSamples==='function'&&channel.id==='UC8C-RJ78JgAYHcNzptz2r7w'){
      try{await store.recordGrowthSamples(channel.id,require('./channel-growth-tracking').videoSamples(channel.id,videos));}
      catch{logger.warn?.('Video growth sample persistence unavailable');}
    }
    return page;
  }

  function quotaResumeGraceMs(reason = '') {
    return /daily quota/i.test(String(reason)) ? DAILY_QUOTA_RESUME_GRACE_MS : 0;
  }

  function scheduleQuotaResume(blockedUntil, reason = '') {
    const retryAt = Number(blockedUntil) + quotaResumeGraceMs(reason);
    if (!Number.isFinite(retryAt) || retryAt <= Date.now()) return;
    if (quotaResumeTimer && quotaResumeAt >= retryAt) return;
    if (quotaResumeTimer) clearTimeoutFn(quotaResumeTimer);
    quotaResumeAt = retryAt;
    const generation = ++quotaResumeGeneration;
    const delay = Math.min(2_147_483_647, Math.max(1, retryAt - Date.now()));
    quotaResumeTimer = setTimeoutFn(() => {
      if (generation !== quotaResumeGeneration) return;
      quotaResumeGeneration += 1;
      quotaResumeTimer = null;
      quotaResumeAt = 0;
      if (retryAt > Date.now()) {
        scheduleQuotaResume(retryAt);
        return;
      }
      logger.info?.('YouTube Data API quota pause expired; resuming SEO work');
      schedule(true);
    }, delay);
    quotaResumeTimer?.unref?.();
  }

  function deferLocalGeneralQuota(retryAt) {
    if (!Number.isFinite(retryAt) || retryAt <= Date.now()) return false;
    if (retryAt > localGeneralBlockedUntil) {
      localGeneralBlockedUntil = retryAt;
      logger.info?.('SEO live work paused by local general reserve until ' + new Date(retryAt).toISOString());
    }
    return true;
  }

  async function markYouTubeQuotaBlocked(state, errorOrRetryAt) {
    if (errorOrRetryAt?.code === 'AMAANA_LOCAL_QUOTA_RESERVE' &&
        !errorOrRetryAt.localQuotaLane &&
        /^Amaana general quota reserve reached/.test(String(errorOrRetryAt.message || ''))) {
      return deferLocalGeneralQuota(errorOrRetryAt.localQuotaRetryAt);
    }
    const recorded = await recordYouTubeDataApiQuotaBlock(store, errorOrRetryAt);
    const retryAt = recorded?.blockedUntil || (typeof errorOrRetryAt === 'number'
      ? errorOrRetryAt : youtubeQuotaRetryAt(errorOrRetryAt));
    if (!Number.isFinite(retryAt) || retryAt <= Date.now()) return false;
    state.youtubeDataApiBlockedUntil = new Date(retryAt).toISOString();
    state.youtubeDataApiBlockReason = recorded?.reason ||
      'YouTube Data API quota or rate limit reached';
    scheduleQuotaResume(retryAt, recorded?.reason || state.youtubeDataApiBlockReason);
    await store.saveSeoSyncState(state);
    logger.warn?.('YouTube Data API work paused until ' + state.youtubeDataApiBlockedUntil +
      ': ' + state.youtubeDataApiBlockReason);
    return true;
  }

  async function assignCatalogPlaylists(state) {
    const assignBacklog = playlistAuto?.assignCatalogBacklog || playlistAuto?.assignPublicBacklog;
    if (!playlistAuto?.enabled || typeof assignBacklog !== 'function') return;
    try {
      const result = await collectiveSeoTasks.run(15,()=>assignBacklog.call(playlistAuto));
      if (result.attempted) logger.info?.('Automatic playlists: attempted ' + result.attempted +
        ' channel videos; assigned ' + result.assigned);
    } catch (error) {
      await markYouTubeQuotaBlocked(state, error);
      logger.warn?.('Automatic playlist scan failed:', error.message);
    }
  }

  async function auditPlaylistCoverage(state) {
    if (!playlistAuto?.enabled || !state.completed ||
        typeof playlistAuto.reconcilePlaylistCoverage !== 'function') return null;
    const previous = state.playlistCoverageAudit || null;
    if (previous?.complete && previous.catalogScanComplete && previous.missingCount === 0 && (!playlistAuto.singleGameMode || (previous.gamePolicyVersion===3 && previous.gameDuplicateCount===0 && previous.gameReviewCount===0 && Date.now()-Date.parse(previous.checkedAt)<24*60*60*1000))) return null;
    const checkedAt = Date.parse(previous?.checkedAt || '');
    const intervalMs = previous?.complete && previous.catalogScanComplete
      ? 24 * 60 * 60 * 1000 : 15 * 60 * 1000;
    if ((!playlistAuto.singleGameMode || previous?.gamePolicyVersion===3) && Number.isFinite(checkedAt) && Date.now() - checkedAt < intervalMs) return null;
    try {
      const report = await playlistAuto.reconcilePlaylistCoverage();
      const audit = {
        checkedAt: report.checkedAt || new Date().toISOString(),
        channelId: report.channelId || state.channelId,
        channelTitle: report.channelTitle || state.channelTitle,
        catalogPages: report.catalogPages || 0,
        catalogCount: report.catalogCount || 0,
        playlistCount: report.playlistCount || 0,
        membershipCount: report.membershipCount || 0,
        coveredCount: report.coveredCount || 0,
        publicCoverageCount: report.publicCoverageCount || 0,
        missingCount: report.missingCount || 0,
        gamePolicyVersion:report.gamePolicyVersion||0,
        gameDuplicateCount:report.gameDuplicateCount||0,
        gameReviewCount:report.gameReviewVideoIds?.length||0,
        failedPlaylistCount: (report.failedPlaylists || []).length,
        complete: report.complete === true,
        catalogScanComplete: report.catalogScanComplete === true,
        requeuedCount: report.requeuedCount || 0
      };
      state.playlistCoverageAudit = audit;
      await store.saveSeoSyncState(state);
      logger.info?.('Automatic playlist coverage audit: ' + audit.coveredCount + '/' +
        audit.catalogCount + ' in a playlist; missing=' + audit.missingCount +
        '; requeued=' + audit.requeuedCount + '; complete=' +
        (audit.complete && audit.catalogScanComplete));
      return audit;
    } catch (error) {
      await markYouTubeQuotaBlocked(state, error);
      logger.warn?.('Automatic playlist coverage audit failed:', error.message);
      return null;
    }
  }

  async function run() {
    if (running || Date.now() < Math.max(youtubeAuthBlockedUntil, localGeneralBlockedUntil)) return;
    running = true;
    lastRun = Date.now();
    let stateForQuota = null;
    try {
      if (!await youtube.isConnected()) {
        if (lastDiagnostic !== 'youtube_disconnected') {
          logger.info?.('SEO worker idle: YouTube is not connected');
          lastDiagnostic = 'youtube_disconnected';
        }
        return;
      }
      stateForQuota = await store.getSeoSyncState();
      const globalQuotaBlock = await getYouTubeDataApiQuotaBlock(store);
      const globalBlockUntil = Number(globalQuotaBlock?.blockedUntil) || 0;
      const parsedLegacyBlockUntil = Date.parse(stateForQuota.youtubeDataApiBlockedUntil || '');
      const legacyBlockUntil = Number.isFinite(parsedLegacyBlockUntil) ? parsedLegacyBlockUntil : 0;
      const blockedUntil = Math.max(globalBlockUntil, legacyBlockUntil);
      const blockReason = globalBlockUntil >= legacyBlockUntil
        ? globalQuotaBlock?.reason || stateForQuota.youtubeDataApiBlockReason
        : stateForQuota.youtubeDataApiBlockReason || globalQuotaBlock?.reason;
      const resumeAt = blockedUntil + quotaResumeGraceMs(blockReason);
      if (resumeAt > Date.now()) {
        scheduleQuotaResume(blockedUntil, blockReason);
        const blockedUntilIso = new Date(blockedUntil).toISOString();
        const resumeAtIso = new Date(resumeAt).toISOString();
        if (lastDiagnostic !== 'youtube_data_quota_blocked') {
          logger.info?.('SEO worker paused until the YouTube Data API quota window resets at ' +
            blockedUntilIso + (resumeAt > blockedUntil ? '; resuming after daily quota grace at ' +
              resumeAtIso : ''));
          lastDiagnostic = 'youtube_data_quota_blocked';
        }
        return;
      }
      const channel = await callYouTubeDataApi(store, () => youtube.ownedChannel());
      let state = stateForQuota;
      if (state.channelId && state.channelId !== channel.id) {
        throw new Error('YouTube channel changed; SEO backfill is paused to avoid mixing channels');
      }
      if(typeof store.recordGrowthSamples==='function'){
        const sample=require('./channel-growth-tracking').channelSample(channel);
        if(sample)try{const saved=await store.recordGrowthSamples(channel.id,[sample]);if(saved)logger.info?.(JSON.stringify({event:'amaana_bloom_channel_sample_saved',views:sample.views,subscribers:sample.subscribers,publicVideos:sample.publicVideos}));}
        catch{logger.warn?.('Channel growth sample persistence unavailable');}
      }
      // A new owner approval can resume a paused catalog exactly once. Persist the marker
      // so a later pause in the dashboard is respected on every subsequent run.
      const approvalId = env.SEO_OWNER_APPROVAL_ID?.trim();
      if (autoPublishEnabled && approvalId && state.ownerApprovalId !== approvalId) {
        state = { ...state, enabled: true, ownerApprovalId: approvalId };
        await store.saveSeoSyncState(state);
        logger.info?.('SEO backfill resumed by one-time owner approval');
      }
      if (state.enabled !== false && state.completed === true && state.viewPriorityScanVersion !== 1) {
        state = { ...state, cursor: null, completed: false, recentAt: null };
        await store.saveSeoSyncState(state);
        logger.info?.('Starting one-time catalog refresh for low-view SEO prioritization');
      }
      state = { ...state, channelId: channel.id, channelTitle: channel.title };
      catalogScanIncomplete = state.enabled !== false && !state.completed;
      const diagnostic = JSON.stringify({ channelId: channel.id, backfillEnabled: state.enabled !== false,
        autoPublishEnabled, providerConfigured: Boolean(env.SEO_AI_API_KEY && env.SEO_AI_MODEL),
        videoAnalysisEnabled: analysisEnabled,
        analysisProviderConfigured: Boolean(env.VIDEO_ANALYSIS_API_KEY ||
          (env.SEO_AI_BASE_URL || '').startsWith('https://generativelanguage.googleapis.com/') && env.SEO_AI_API_KEY) });
      if (diagnostic !== lastDiagnostic) {
        logger.info?.(`SEO worker configuration: ${diagnostic}`);
        lastDiagnostic = diagnostic;
      }
      if (!state.recentAt || Date.now() - Date.parse(state.recentAt) >= recentScanIntervalMs ||
          (state.enabled !== false && !state.completed && !state.cursor)) {
        const recent = await catalogPage(channel, null);
        state.recentAt = new Date().toISOString();
        if (!state.completed && !state.cursor) {
          state.cursor = recent.nextPageToken;
          if (!state.cursor) state.completed = true;
        }
        await store.saveSeoSyncState(state);
      }
      if (state.enabled !== false && !state.completed && state.cursor) {
        for (let pageNumber = 0; pageNumber < catalogPagesPerRun && state.cursor; pageNumber += 1) {
          const page = await catalogPage(channel, state.cursor);
          state.cursor = page.nextPageToken;
          if (!state.cursor) state.completed = true;
          await store.saveSeoSyncState(state);
        }
      }
      if (state.enabled !== false && state.completed === true && state.viewPriorityScanVersion !== 1) {
        state = { ...state, viewPriorityScanVersion: 1 };
        await store.saveSeoSyncState(state);
        logger.info?.('Low-view SEO catalog refresh completed');
      }
      catalogScanIncomplete = state.enabled !== false && !state.completed;
      const metadataPeerLimit = 5000;
      let metadataPeers = [];
      let metadataPeerCatalogComplete = false;
      if (state.enabled !== false && state.completed === true &&
          typeof store.listPublicSeoMetadata === 'function' &&
          typeof store.countPublicSeoVideos === 'function') {
        try {
          metadataPeers = await store.listPublicSeoMetadata(channel.id, metadataPeerLimit);
          const publicCatalogCount = Number(await store.countPublicSeoVideos(channel.id));
          metadataPeerCatalogComplete = Array.isArray(metadataPeers) &&
            Number.isSafeInteger(publicCatalogCount) &&
            publicCatalogCount === metadataPeers.length && publicCatalogCount <= metadataPeerLimit &&
            !catalogScanIncomplete;
          if (!metadataPeerCatalogComplete) {
            logger.info?.('SEO metadata autopilot paused: public metadata catalog is incomplete');
          }
        } catch (error) {
          metadataPeers = [];
          logger.warn?.('SEO public metadata catalog could not be verified:', error.message);
        }
      }
      if (typeof youtube.hasAnalyticsReadAccess === 'function' &&
          typeof youtube.googleSearchTraffic === 'function' &&
          typeof store.countPublicSeoVideos === 'function' &&
          typeof store.listYoutubeSearchCandidates === 'function' &&
          typeof store.saveYoutubeSearchSnapshots === 'function') {
        try {
          const retryDisabledApiOnStartup = analyticsStartupRecheckPending &&
            isYoutubeAnalyticsApiDisabledError(state.youtubeSearchAnalyticsLastError);
          analyticsStartupRecheckPending = false;
          if (retryDisabledApiOnStartup) {
            logger.info?.('Retrying YouTube Analytics once after a previously disabled API became available');
          }
          const analyticsRun = await runYoutubeSearchAutopilot({ store, youtube, state, logger,
            batchSize: Number(env.YOUTUBE_SEARCH_ANALYTICS_BATCH_SIZE) || 20,
            retryDisabledApiOnStartup });
          state = analyticsRun.state || state;
          if (analyticsRun.updatedCount) logger.info?.('Google referral and YouTube Search metrics refreshed for ' +
            analyticsRun.updatedCount + ' low-view-priority videos');
        } catch (error) {
          logger.warn?.('YouTube search analytics autopilot failed:', error.message);
        }
      }
      if (typeof youtube.hasAnalyticsReadAccess === 'function' &&
          typeof youtube.videoQualityReports === 'function' &&
          typeof store.listDrafts === 'function' && typeof store.updateDraft === 'function') {
        try {
          const qualityRun = await runYoutubeQualityAutopilot({ store, youtube, state, logger,
            batchSize: Number(env.YOUTUBE_VIDEO_QUALITY_BATCH_SIZE) || 5 });
          state = qualityRun.state || state;
          if (qualityRun.updatedCount) logger.info?.('YouTube retention quality assessed for ' +
            qualityRun.updatedCount + ' mature 15-minute highlights');
        } catch (error) {
          logger.warn?.('YouTube video quality autopilot failed:', error.message);
        }
      }
      // Existing owner-approved public SEO lane, independent of the AI provider.
      // Stage at most three independently verified source-only packages, even
      // when the model provider is healthy; conserve generation quota for footage.
      // The normal publisher enforces
      // ownership, complete catalog, duplicate checks, live freshness and daily budget.
      if (publisher && autoPublishEnabled && metadataPeerCatalogComplete &&
          env.AMAANA_FULL_PUBLIC_DRAIN==='true' && state.enabled!==false &&
          typeof store.listLocalDescriptionCandidates==='function' &&
          typeof store.stageLocalDescriptionPackage==='function') {
        try {
        const {localDescriptionPackage}=require('./local-description-fallback');
        const {findMetadataConflicts}=require('./metadata-uniqueness');
        const specialists=require('./local-seo-specialists');
        let staged=0,inspected=0,held=0,verified=0,marketRanked=0,unchangedRejectedSkipped=0;
        const rejectedByReason={};const noteReject=reason=>{rejectedByReason[reason]=(rejectedByReason[reason]||0)+1;};
        const candidates=await store.listLocalDescriptionCandidates(channel.id,500);
        const ordered=env.AMAANA_VIDIQ_TREND_PRIORITY==='true'?specialists.rankCandidates(candidates):candidates;
        for(const candidate of ordered){
          if(staged>=3)break;
          if(candidate.source?.channelId!==channel.id)continue;
          if(descriptionRejections.has(candidate,channel.id)){unchangedRejectedSkipped++;continue;}
          inspected++;
          const pkg=localDescriptionPackage(candidate.source,noteReject);
          if(!pkg){held++;descriptionRejections.remember(candidate,channel.id);continue;}
          if(!specialists.verifyDescriptionSwap(candidate.source,pkg,channel.id)){held++;noteReject('independent_verifier_rejected');descriptionRejections.remember(candidate,channel.id);continue;}
          verified++;
          if(env.AMAANA_VIDIQ_TREND_PRIORITY==='true'&&specialists.marketRank(candidate.source)>0)marketRanked++;
          if(findMetadataConflicts({title:pkg.titles.search[0],description:pkg.description,videoId:candidate.videoId,peers:metadataPeers}).length){held++;continue;}
          if(await store.stageLocalDescriptionPackage(candidate,channel.id,pkg))staged++;
        }
        logger.info?.(JSON.stringify({event:'amaana_local_description_fallback',inspected,staged,held,verified,marketRanked,unchangedRejectedSkipped,rejectionCacheSize:descriptionRejections.size(),aiCalls:0,rejectedByReason}));
        } catch(error) {
          logger.warn?.('Local description fallback deferred: '+String(error.message).slice(0,160));
        }
      }
      if (typeof store.recoverStaleSeoClaims === 'function') {
        const recovered = await collectiveSeoTasks.run(17, async()=>({recovered:await store.recoverStaleSeoClaims(channel.id)})).then(result=>result.recovered);
        if (recovered) logger.info?.('Recovered ' + recovered + ' expired SEO processing claims; existing queued jobs unchanged');
      }
      await assignCatalogPlaylists(state);
      if (Date.parse(state.youtubeDataApiBlockedUntil) > Date.now()) return;
      const coverageAudit = await auditPlaylistCoverage(state);
      if (Date.parse(state.youtubeDataApiBlockedUntil) > Date.now()) return;
      if (coverageAudit?.requeuedCount) await assignCatalogPlaylists(state);
      if (publisher && state.enabled !== false) {
        if (env.AMAANA_SEO_READBACK==='true' && typeof store.listSeoReadbackCandidates==='function') {
          const audit=await collectiveSeoTasks.run(23,()=>auditPublishedMetadata({store,youtube,channelId:channel.id,limit:50}))
            .catch(()=>({readErrors:1,quotaBlocked:false}));
          const coverage=typeof store.seoReadbackCoverage==='function'?await store.seoReadbackCoverage(channel.id).catch(()=>null):null;
          logger.info?.(JSON.stringify({event:'amaana_seo_publication_readback',...audit,coverage}));
          if(audit.localQuotaDeferred&&deferLocalGeneralQuota(audit.localQuotaRetryAt))return;
          if(audit.quotaBlocked){await markYouTubeQuotaBlocked(state,audit.quotaRetryAt);return;}
        }
        if (metadataPeerCatalogComplete) {
          const publication = await publisher.publishPending(20, metadataPeers, metadataPeerCatalogComplete)
            .catch((error) => { logger.warn?.('SEO auto publish scan failed:', error.message); return null; });
          if (publication?.localQuotaDeferred && deferLocalGeneralQuota(publication.localQuotaRetryAt)) return;
          if (publication?.quotaBlocked) {
            await markYouTubeQuotaBlocked(state, publication.quotaRetryAt);
            return;
          }
        } else {
          logger.info?.('SEO automatic video edits remain paused until the public metadata catalog is complete');
        }
        await publisher.updateChannel().catch(async (error) => {
          await markYouTubeQuotaBlocked(state, error);
          logger.warn?.('SEO channel update failed:', error.message);
        });
        if (Date.parse(state.youtubeDataApiBlockedUntil) > Date.now()) return;
      }
      if (state.enabled !== false && typeof store.listLocalSeoPreflightCandidates === 'function' &&
          typeof store.saveLocalSeoPreflight === 'function') {
        try {
          const localCandidates = await store.listLocalSeoPreflightCandidates(channel.id, LOCAL_PREFLIGHT_VERSION, 100);
          const localStats = { inspected: 0, saved: 0, substantialText: 0, ownerEvidence: 0, needsEvidence: 0, draftsReady: 0, draftsNoChange: 0, draftsHeld: 0 };
          for (const candidate of localCandidates.slice(0, 100)) {
            if (candidate.source?.channelId !== channel.id || candidate.source?.privacyStatus !== 'public') continue;
            const result = localMetadataPreflight(candidate.source, candidate.context);
            result.localDraft = localMetadataDraft(candidate.source, candidate.context);
            localStats.inspected++;
            if (!await store.saveLocalSeoPreflight(candidate, result, channel.id)) continue;
            localStats.saved++;
            if (result.lane === 'substantial_text') localStats.substantialText++; else localStats.needsEvidence++;
            if (result.skipFootage) localStats.ownerEvidence++;
            if (result.localDraft.state === 'draft_ready') localStats.draftsReady++;
            else if (result.localDraft.state === 'no_change') localStats.draftsNoChange++;
            else localStats.draftsHeld++;
          }
          if (localStats.inspected) logger.info?.('Local SEO preflight: ' + JSON.stringify(localStats));
        } catch (error) {
          logger.warn?.('Local SEO preflight deferred: ' + error.message);
        }
      }
      const gemini = (env.SEO_AI_BASE_URL || '').startsWith('https://generativelanguage.googleapis.com/');
      // Backfill footage independently: never erase a package just to attempt analysis.
      // Use a small bounded batch so old footage cannot consume the whole generation window.
      if (state.enabled !== false && analysisEnabled && env.SEO_AI_API_KEY && env.SEO_AI_MODEL &&
          (env.VIDEO_ANALYSIS_API_KEY || gemini) &&
          !(Date.parse(state.videoAnalysisBlockedUntil) > Date.now()) &&
          !(analysisSharesSeoQuota && Date.parse(state.providerBlockedUntil) > Date.now()) &&
          typeof store.listSeoNeedsAnalysis === 'function' &&
          typeof store.stageSeoEvidenceRefresh === 'function') {
        const limit = Math.min(analysisBatchSize, analysisSharesSeoQuota ? 1 : 2);
        let candidates = await store.listSeoNeedsAnalysis(limit);
        const targetId = String(env.AMAANA_YOUTUBE_REVIEW_VIDEO_ID || '').trim();
        // Restrict the review to the actual configured creator channel and public completed uploads.
        if (/^[A-Za-z0-9_-]{11}$/.test(targetId) && channel.id === 'UC8C-RJ78JgAYHcNzptz2r7w' &&
            reviewedTarget !== targetId && Date.now() >= nextTargetReviewAt) {
          nextTargetReviewAt = Date.now() + 6 * 60 * 60 * 1000;
          const live = await callYouTubeDataApi(store, () => youtube.getVideo(targetId));
          if (live?.snippet?.channelId === channel.id && live?.status?.privacyStatus === 'public' &&
              (!live.snippet.liveBroadcastContent || live.snippet.liveBroadcastContent === 'none')) {
            const cached = await store.getVideoAnalysis(targetId);
            const source = normalizeSource(live);
            const refreshGameplayEvidence = needsGameplayHighlightRefresh(cached, source);
            if (refreshGameplayEvidence || !reportTargetReview(targetId, cached?.analysis)) {
              candidates = [{videoId: targetId, source, ownerContentReview: true, refreshGameplayEvidence},
                ...(candidates || []).filter(item => item.videoId !== targetId)];
            }
          } else {
            logger.warn?.(JSON.stringify({event: 'amaana_youtube_content_review_blocked',
              videoId: targetId, reason: 'not_owned_public_completed_video'}));
          }
        }
        let analyzed = 0;
        let staged = 0;
        let lensSlots=0;
        const lens=require('./lens-direct-youtube-review');
        if(Date.now()>=nextDirectLensCheckAt&&lens.reviewEnabled(env)&&channel.id==='UC8C-RJ78JgAYHcNzptz2r7w'&&store.pool?.query&&typeof store.claimLensDirectReview==='function'&&typeof store.saveLensDirectReview==='function'&&store.pool.waitingCount===0){
          try{
            nextDirectLensCheckAt=Date.now()+3600000;
            const groups=await require('./bottleneck-collective').ownedMomentCandidates(store.pool);
            for(const lead of lens.publicLeads(groups)){
              if(!await store.claimLensDirectReview(new Date().toISOString().slice(0,10),lead))continue;
              lensSlots=1;
              const live=await callYouTubeDataApi(store,()=>youtube.getVideo(lead.videoId));
              const result=await lens.reviewDirect({lead,live,durationSeconds:normalizeSource(live).durationSeconds,env,beforeRequest:beforeAiRequest});
              await store.saveLensDirectReview({...result,checkedAt:new Date().toISOString()});
              logger.info?.(JSON.stringify({event:'amaana_lens_direct_youtube_review',...result}));
              break;
            }
          }catch{logger.warn?.(JSON.stringify({event:'amaana_lens_direct_youtube_review',state:'read_or_admission_failed',publication:false}));}
        }
        for (const candidate of (candidates || []).slice(0, Math.max(0,limit-lensSlots))) {
          if (candidate.source?.channelId !== channel.id || candidate.source?.privacyStatus !== 'public') continue;
          try {
            if (!candidate.ownerContentReview && typeof youtube.getVideo === 'function') {
              const live = await callYouTubeDataApi(store, () => youtube.getVideo(candidate.videoId));
              if (live?.snippet?.channelId !== channel.id || live?.status?.privacyStatus !== 'public') continue;
              if (live.snippet.liveBroadcastContent && live.snippet.liveBroadcastContent !== 'none') continue;
            }
            const analysis = await videoAnalysis(candidate, state);
            if (analysis) {
              analyzed += 1;
              if (candidate.ownerContentReview) reportTargetReview(candidate.videoId, analysis);
              else {
                const refreshed=await store.stageSeoEvidenceRefresh(candidate);
                if(refreshed)staged+=1;
                if(typeof store.reconcileNarrowAnalysis==='function'){
                  try{
                    const receipt=await store.reconcileNarrowAnalysis(candidate,channel.id);
                    logger.info?.(JSON.stringify({event:'amaana_analysis_muse_handoff',
                      staged:refreshed===true,state:receipt.state,detail:receipt.detail||null,
                      substantive:receipt.substantive===true,analysisAdvisory:receipt.analysisAdvisory===true,
                      reviewState:receipt.reviewState||null,reviewReason:receipt.reviewReason||null,
                      analysisSummaryPresent:receipt.analysisSummaryPresent===true,
                      publication:false,additionalModelCalls:0}));
                  }catch{logger.warn?.(JSON.stringify({event:'amaana_analysis_muse_handoff',state:'local_review_deferred',staged:refreshed===true,publication:false}));}
                }
              }
            }
          } catch (error) {
            if (!error.sharedProviderRateLimit) throw error;
            state.providerBlockedUntil = state.videoAnalysisBlockedUntil ||
              new Date(Date.now() + quotaCooldown(error)).toISOString();
            state.providerError = 'Shared AI quota exhausted during independent footage analysis';
            await store.saveSeoSyncState(state);
            return; // Do not probe the same shared quota again in this run.
          }
          if (Date.parse(state.videoAnalysisBlockedUntil) > Date.now()) break;
        }
        if (analyzed || staged) logger.info?.('Independent footage analysis: analyzed=' + analyzed +
          '; evidence refresh staged=' + staged + '; existing packages retained');
      }
      if (!env.SEO_AI_API_KEY || !env.SEO_AI_MODEL || state.enabled === false) return;
      if (!legacyTagRecoveryChecked && typeof store.requeueLegacySeoTagFailures === 'function') {
        try {
          const requeued = await store.requeueLegacySeoTagFailures();
          legacyTagRecoveryChecked = true;
          if (requeued) logger.info?.(`Requeued ${requeued} failed SEO packages with legacy tag-format errors`);
        } catch (error) {
          logger.warn?.(`Legacy SEO tag-failure recovery failed: ${error.message}`);
        }
      }
      const counts = await store.seoCounts();
      logger.info?.(`SEO queue statuses: ${JSON.stringify(counts.statuses || {})}; attemptedToday=${counts.attemptedToday}`);
      if (typeof store.seoQueueEligibility === 'function') {
        const eligibility = await store.seoQueueEligibility(channel.id);
        if (eligibility) logger.info?.('SEO queue eligibility: ' + JSON.stringify(eligibility));
      }
      const probeTag = gemini ? `final:${env.SEO_AI_FINAL_MODEL || 'gemini-3.8-flash'}` : null;
      if (Date.parse(state.providerBlockedUntil) > Date.now()) {
        // A newly configured model gets one probe; subsequent starts respect the pause.
        if (!probeTag || state.providerProbeTag === probeTag) return;
      }
      if (probeTag && state.providerProbeTag !== probeTag) {
        state.providerProbeTag = probeTag;
        await store.saveSeoSyncState(state);
      }
      // Keep publication/readback and catalog scans from starving behind a daily AI batch.
      // The persisted daily budget still applies across all runs.
      const remaining = Math.max(0, dailyLimit - counts.attemptedToday);
      const runLimit = seoGenerationRunLimit(remaining, autoPublishEnabled, catalogScanIncomplete);
      const generationStartedAt = Date.now();
      let channelUpdatedAfterPublish = false;
      for (let index = 0; index < runLimit; index += 1) {
        if (autoPublishEnabled && index > 0 && Date.now() - generationStartedAt >= 120_000) {
          logger.info?.('SEO generation yielded for catalog and publication fairness');
          break;
        }
        const job = await store.claimSeoVideo(channel.id);
        if (!job) break;
        try {
          // Catalog rows start with an empty JSON context; normalize it before reading markers.
          const context = normalizeContext(job.context, job.source.durationSeconds, true);
          const baseUrl = env.SEO_AI_BASE_URL || 'https://api.openai.com/v1';
          const fallbackModel = baseUrl.startsWith('https://generativelanguage.googleapis.com/')
            ? env.SEO_AI_FALLBACK_MODEL || 'gemini-3.5-flash-lite' : null;
          const secondaryNativeModel = fallbackModel
            ? env.SEO_AI_SECONDARY_MODEL || 'gemini-3.1-flash-lite' : null;
          const finalNativeModel = fallbackModel
            ? env.SEO_AI_FINAL_MODEL || 'gemini-3.8-flash' : null;
          const localEvidence = localMetadataPreflight(job.source, context);
          const analysis = await videoAnalysis(job, state, { skipFootage: localEvidence.skipFootage });
          // Persist the review before generation: a later provider timeout must
          // not discard already acquired evidence or require another model call.
          if (analysis?.schemaVersion===1 && job.source.privacyStatus==='public' &&
              job.source.channelId===channel.id && typeof store.reconcileNarrowAnalysis==='function') {
            try {
              const receipt=await store.reconcileNarrowAnalysis(job,channel.id);
              logger.info?.(JSON.stringify({event:'amaana_analysis_muse_handoff',lane:'generation',
                state:receipt.state,detail:receipt.detail||null,
                substantive:receipt.substantive===true,analysisAdvisory:receipt.analysisAdvisory===true,
                      reviewState:receipt.reviewState||null,reviewReason:receipt.reviewReason||null,
                      analysisSummaryPresent:receipt.analysisSummaryPresent===true,
                publication:false,additionalModelCalls:0}));
            } catch {
              logger.warn?.(JSON.stringify({event:'amaana_analysis_muse_handoff',lane:'generation',
                state:'local_review_deferred',publication:false}));
            }
          }
          // A provider pause must not discard fresh local market evidence.
          // Explicit cache-only mode cannot issue new YouTube requests.
          let marketEvidence = await market?.research(job.source, {
            cacheOnly: Date.parse(state.youtubeDataApiBlockedUntil) > Date.now()
          }).catch((error) => { logger.warn?.(`SEO market lookup ${job.videoId} failed: ${error.message}`); }) || null;
          const vidiqEvidence = await vidiqMarket?.research(job.source, context, analysis)
            .catch((error) => { logger.warn?.(`VidIQ lookup ${job.videoId} failed: ${error.message}`); }) || null;
          if (vidiqEvidence) {
            marketEvidence = marketEvidence
              ? { ...marketEvidence, vidiq: vidiqEvidence }
              : { game: vidiqEvidence.game, query: null, observedAt: null,
                metrics: { sampleCount: 0, phraseSuggestionsEligible: false,
                  phraseSuggestionReason: 'vidIQ keyword estimates are separate from YouTube search-result samples' },
                terms: [], samples: [], vidiq: vidiqEvidence };
          }
          if (Number(market?.getQuotaBlockedUntil?.() || 0) > Date.now()) {
            await markYouTubeQuotaBlocked(state, market.getQuotaBlockedUntil());
          }
          const comparisonPeers = metadataPeers.filter((peer) => String(peer.videoId) !== String(job.videoId));
          const localDraftHint=typeof store.getOfflineSeoHint==='function'&&job.source.privacyStatus==='public'
            ?await store.getOfflineSeoHint(job.videoId,channel.id,job.claimToken).catch(()=>null):null;
          let generated = await generate(job.source, context, {
            apiKey: env.SEO_AI_API_KEY, model: env.SEO_AI_MODEL,
            baseUrl, fallbackModel, secondaryNativeModel, finalNativeModel,
            analysis, marketEvidence, metadataPeers: comparisonPeers, localDraftHint,
            timeoutMs: env.SEO_AI_TIMEOUT_MS, circuitBreaker,
            beforeRequest: beforeAiRequest,
            ...(sleep ? { sleep } : {}),
            onFallback: (fallback) => logger.info?.(`SEO provider HTTP 503; trying fallback model ${fallback}`),
            onNativeFallback: (fallback) => logger.info?.(`SEO provider HTTP 503; trying native route with ${fallback}`),
            onSecondNativeFallback: (fallback) => logger.info?.(`SEO provider HTTP 503; trying second native model ${fallback}`),
            onFinalNativeFallback: (fallback) => logger.info?.(`SEO provider HTTP 503; trying final native model ${fallback}`)
          });
          generated = addVidIQReviewGate(generated, vidiqEvidence ? {
            ...vidiqEvidence, sourceTitle: job.source.title,
            sourceDescription: job.source.description, ownerPrimaryKeyword: context.primaryKeyword,
            ownerTopic: context.topic, ownerTakeaways: context.takeaways, ownerVideoType: context.videoType
          } : null);
          if (job.source.privacyStatus === 'public') {
            generated.metadataCatalogComplete = metadataPeerCatalogComplete;
            if (!metadataPeerCatalogComplete) {
              generated.missingEvidence = Array.isArray(generated.missingEvidence)
                ? generated.missingEvidence : [];
              if (!generated.missingEvidence.some((warning) => /public metadata catalog is incomplete/i.test(String(warning)))) {
                generated.missingEvidence.push('Public metadata catalog is incomplete; owner review is required before automatic edits');
              }
            }
          }
          const committed = await store.finishSeoVideo(job.videoId, job.claimToken, generated, null);
          if (committed === false) {
            logger.info?.('SEO generation discarded because the claim changed: ' + job.videoId);
            continue;
          }
          if (job.source.privacyStatus === 'public') {
            metadataPeers = metadataPeers.filter((peer) => String(peer.videoId) !== String(job.videoId));
            metadataPeers.unshift({ videoId: job.videoId,
              title: generated.titles?.hybrid?.[0] || generated.titles?.search?.[0] || '',
              description: generated.description || '' });
            if (metadataPeers.length > metadataPeerLimit) metadataPeers.pop();
          }
          logger.info?.(`SEO package ${job.videoId} generated: ${generated.missingEvidence.length ? 'needs_review' : 'ready'}`);
          if (publisher && metadataPeerCatalogComplete && !(Date.parse(state.youtubeDataApiBlockedUntil) > Date.now())) {
            const outcome = await publisher.publishVideo(job.videoId, metadataPeers,
              { catalogComplete: metadataPeerCatalogComplete })
              .catch((error) => { logger.warn?.(`SEO auto publish ${job.videoId} failed:`, error.message); });
            if (outcome?.localQuotaDeferred && deferLocalGeneralQuota(outcome.localQuotaRetryAt)) return;
            if (outcome?.quotaBlocked) {
              await markYouTubeQuotaBlocked(state, outcome.quotaRetryAt);
            }
            if (outcome?.state === 'applied' && !channelUpdatedAfterPublish) {
              await publisher.updateChannel()
                .catch(async (error) => {
                  await markYouTubeQuotaBlocked(state, error);
                  logger.warn?.('SEO channel update failed:', error.message);
                });
              channelUpdatedAfterPublish = true;
            }
          }
          if (state.providerBlockedUntil || state.consecutive503s) {
            state.providerBlockedUntil = null;
            state.providerError = null;
            state.consecutive503s = 0;
            await store.saveSeoSyncState(state);
          }
        } catch (error) {
          logger.error(`SEO package ${job.videoId} failed:`, error.message,
            error.status ? `route=${error.route || 'unknown'} contentType=${error.contentType || 'unknown'}` : '');
          const balanceBlocked = error.status === 402;
          const generationTimedOut=error.name==='TimeoutError'||error.name==='AbortError'||error.code==='ETIMEDOUT';
          const transientProviderError = generationTimedOut || [408, 429, 500, 502, 503, 504].includes(error.status);
          const sharedProviderBlock = error.sharedProviderRateLimit === true;
          const permissionPause = providerPermissionPause(error);
          await store.finishSeoVideo(job.videoId, job.claimToken, null, {
            message: String(error.message).slice(0, 300), attempts: job.attempts,
            retry: balanceBlocked || transientProviderError || sharedProviderBlock || Boolean(permissionPause) || job.attempts < 3
          });
          if (balanceBlocked || transientProviderError || sharedProviderBlock || permissionPause) {
            state.consecutive503s = error.status === 503 ? (state.consecutive503s || 0) + 1 : 0;
            const pauseMs = permissionPause || (balanceBlocked ? 120 * 60 * 1000 : error.status === 429
              ? quotaCooldown(error)
              : error.status === 503 ? Math.min(120, 15 * 2 ** state.consecutive503s) * 60 * 1000
                : 15 * 60 * 1000);
            state.providerBlockedUntil = new Date(Date.now() + pauseMs).toISOString();
            state.providerError = permissionPause ? 'AI provider authorization requires attention (HTTP ' + Number(error.status) + ')' : balanceBlocked ? 'AI provider balance is insufficient (HTTP 402)' :
              `AI provider temporarily unavailable (${generationTimedOut?'request timeout':'HTTP '+error.status}); queued videos will retry`;
            await store.saveSeoSyncState(state);
            break;
          }
          if (state.consecutive503s) {
            state.consecutive503s = 0;
            await store.saveSeoSyncState(state);
          }
        }
      }
      if (publisher && !(Date.parse(state.youtubeDataApiBlockedUntil) > Date.now()) &&
          !channelUpdatedAfterPublish) {
        await publisher.updateChannel().catch(async (error) => {
          await markYouTubeQuotaBlocked(state, error);
          logger.warn?.('SEO channel update failed:', error.message);
        });
      }
    } catch (error) {
      if (error?.code === 'AMAANA_LOCAL_QUOTA_RESERVE' && !error.localQuotaLane &&
          /^Amaana general quota reserve reached/.test(String(error.message || '')) &&
          deferLocalGeneralQuota(error.localQuotaRetryAt)) return;
      if (stateForQuota && isYouTubeQuotaError(error)) {
        await markYouTubeQuotaBlocked(stateForQuota, error);
      } else {
        throw error;
      }
    } finally {
      running = false;
      if (rerunRequested) {
        rerunRequested = false;
        schedule(true);
      }
    }
  }

  function schedule(force = false) {
    if (Date.now() < localGeneralBlockedUntil) return;
    if (running) { if (force) rerunRequested = true; return; }
    const minimumInterval = catalogScanIncomplete ? 5 * 60 * 1000 : recentScanIntervalMs;
    if (scheduled || !force && Date.now() - lastRun < minimumInterval) return;
    scheduled = true;
    setImmediateFn(async () => {
      scheduled = false;
      try { await run(); } catch (error) {
        if (isYouTubeAuthorizationError(error)) {
          youtubeAuthBlockedUntil = Date.now() + 30 * 60 * 1000;
          logger.warn?.('SEO backfill paused; reconnect YouTube in the owner dashboard');
        } else {
          logger.error('SEO backfill failed:', error.message);
        }
      }
    });
  }

  const scanTimer = setInterval(() => schedule(), 5 * 60 * 1000);
  scanTimer.unref?.();

  async function registerUpload(videoId, fields) {
    // Record the video immediately; YouTube's read API may not expose an upload while it processes.
    const video = await callYouTubeDataApi(store, () => youtube.getVideo(videoId)).catch(() => null);
    const source = video ? normalizeSource(video) : {
      title: fields.title, description: fields.description || '', tags: fields.tags || [],
      channelId: null, publishedAt: new Date().toISOString(),
      privacyStatus: 'private', durationSeconds: fields.durationSeconds ?? null
    };
    if (source.durationSeconds === null && fields.durationSeconds != null) source.durationSeconds = fields.durationSeconds;
    await store.upsertSeoVideo(videoId, source);
    if (fields.context || fields.markers) {
      const context = normalizeContext({ ...fields.context, markers: fields.markers || fields.context?.markers || [] },
        source.durationSeconds, Boolean(fields.markers));
      await store.updateSeoContext(videoId, context);
    }
    const playlistResult = fields.playlistAssignment;
    if (playlistResult && !['daily_limit', 'disabled', 'ineligible'].includes(playlistResult.state) &&
        typeof store.markSeoPlaylistResult === 'function') {
      await store.markSeoPlaylistResult(videoId, playlistResult);
    }
    schedule(true);
  }

  async function status() {
    const [state, counts, youtubeAnalyticsAuthorized, vidiqStatus] = await Promise.all([
      store.getSeoSyncState(), store.seoCounts(),
      typeof youtube.hasAnalyticsReadAccess === 'function' ? youtube.hasAnalyticsReadAccess() : false,
      vidiqMarket?.status?.() || null
    ]);
    return { ...state, ...counts, dailyLimit, analysisBatchSize, aiRequestIntervalMs,
      videoAnalysisEnabled: analysisEnabled,
      providerConfigured: Boolean(env.SEO_AI_API_KEY && env.SEO_AI_MODEL), autoPublishEnabled,
      youtubeAnalyticsAuthorized, vidiqMarket: vidiqStatus,
      catalogPagesPerRun, recentScanIntervalMs, running };
  }

  async function setBackfill(enabled, restart = false) {
    const state = await store.getSeoSyncState();
    const updated = { ...state, enabled };
    if (restart) {
      updated.cursor = null;
      updated.completed = false;
      updated.recentAt = null;
      updated.playlistCoverageAudit = null;
      if (typeof store.resetSeoPlaylistResults === 'function') {
        const requeued = await store.resetSeoPlaylistResults();
        if (requeued) logger.info?.(`Requeued ${requeued} videos for automatic playlist matching`);
      }
    }
    if (enabled) { updated.providerBlockedUntil = null; updated.providerError = null; }
    await store.saveSeoSyncState(updated);
    if (enabled) schedule(true);
    return updated;
  }

  async function resumeAfterYouTubeReconnect() {
    youtubeAuthBlockedUntil = 0;
    playlistAuto?.resumeAfterYouTubeReconnect?.();
    if (typeof store.requeueSeoPlaylistAuthorizationFailures === 'function') {
      const requeued = await store.requeueSeoPlaylistAuthorizationFailures();
      if (requeued) logger.info?.(`Requeued ${requeued} playlist assignments after YouTube reconnect`);
    }
    if (typeof store.requeueSeoAuthorizationFailures === 'function') {
      const requeued = await store.requeueSeoAuthorizationFailures();
      if (requeued) logger.info?.(`Requeued ${requeued} public SEO updates after YouTube reconnect`);
    }
    if (typeof store.getSeoSyncState !== 'function' || typeof store.saveSeoSyncState !== 'function') return;
    const state = await store.getSeoSyncState();
    await store.saveSeoSyncState({ ...state,
      youtubeSearchAnalyticsNeedsReconnect: false,
      youtubeSearchAnalyticsRetryAfter: null,
      youtubeSearchAnalyticsLastError: null,
      youtubeSearchAnalyticsRunDate: null,
      youtubeQualityAnalyticsNeedsReconnect: false,
      youtubeQualityAnalyticsRetryAfter: null,
      youtubeQualityAnalyticsLastError: null,
      youtubeQualityAnalyticsRunDate: null
    });
  }

  function scheduleOfflineBacklog() {
    if (running || scheduled || Date.now() < Math.max(youtubeAuthBlockedUntil,localGeneralBlockedUntil) || Date.now() - lastRun < 15 * 60 * 1000) return false;
    schedule(true);
    return true;
  }

  return { schedule, scheduleOfflineBacklog, run, registerUpload, status, setBackfill, resumeAfterYouTubeReconnect, collectiveTaskStatus:collectiveSeoTasks.status };
}

module.exports = { VIDIQ_OWNER_REVIEW_REASON, addVidIQReviewGate, seoGenerationRunLimit, createSeoWorker };
