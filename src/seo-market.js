const { isYouTubeAuthorizationError } = require('./channel-tags');
const { youtubeQuotaDate, callYouTubeDataApi, getYouTubeDataApiQuotaBlock,
  isYouTubeQuotaError, recordYouTubeDataApiQuotaBlock } = require('./youtube-quota');

const DAY_MS = 24 * 60 * 60 * 1000;
const VELOCITY_PRIOR_DAYS = 2;
const MIN_MARKET_SAMPLE_AGE_DAYS = 1 / 24;
const MIN_MARKET_PHRASE_SAMPLE_COUNT = 8;
const MIN_MARKET_CHANNEL_COUNT = 4;
const MIN_POSITIVE_VIEW_CHANNEL_COUNT = 3;
const MIN_REPEATED_PHRASE_DOCUMENTS = 3;
const MIN_REPEATED_PHRASE_CHANNELS = 3;
const MIN_MARKET_PHRASE_CONFIDENCE = 0.25;
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'your', 'you',
  'game', 'gameplay', 'video', 'live', 'stream', 'clip', 'short', 'shorts', 'official']);

// External chart ranks guide research scheduling, not metadata claims.
const MARKET_SEED = Object.freeze({
 observedAt:'2026-12-13T00:00:00Z', expiresAt:'2026-12-20T00:00:00Z',
 sources:['https://blog.playstation.com/2026/12/07/playstation-store-november-2026s-top-downloads/','https://www.twitchmetrics.net/games/viewership'],
 gta6:{ps5UsCanadaRank:1,ps5EuRank:1,twitchRank:1,twitchViewerHours30d:244437215}
});
function researchSeedGames(now=Date.now()){
 const fresh=now>=Date.parse(MARKET_SEED.observedAt)&&now<Date.parse(MARKET_SEED.expiresAt);
 return fresh?['Grand Theft Auto VI','ARC Raiders','NARAKA: BLADEPOINT']:['ARC Raiders','NARAKA: BLADEPOINT'];
}
const GAMES = [
  ['Grand Theft Auto VI', /\b(?:GTA|Grand\s+Theft\s+Auto)\s*(?:VI|6)\b/i],
  ['Grand Theft Auto V', /\b(?:GTA|Grand\s+Theft\s+Auto)\s*(?:V|5)\b/i],
  ['Fortnite', /\bFortnite\b/i],
  ['Call of Duty: Modern Warfare 4', /\b(?:Call\s+of\s+Duty\s*:?\s*)?Modern\s+Warfare\s*(?:4|IV)\b/i],
  ['Call of Duty: Warzone', /\b(?:Call\s+of\s+Duty\s*:?\s*)?Warzone\b/i],
  ['ARC Raiders', /\bARC\s+Raiders\b/i],
  ['NARAKA: BLADEPOINT', /\bNARAKA\b/i],
  ['Apex Legends', /\bApex\s+Legends\b/i],
  ['Mortal Kombat', /\bMortal\s+Kombat\b/i],
  ['Days Gone', /\bDays\s+Gone\b/i],
  ['Super Animal Royale', /\bSuper\s+Animal\s+Royale\b/i],
  ['Metal Gear Solid V', /\bMetal\s+Gear\s+Solid\b/i],
  ['Off The Grid', /\bOff\s+The\s+Grid\b/i]
];

function detectGame(source) {
  const text = `${source?.title || ''} ${String(source?.description || '').slice(0, 250)}`;
  const titleMatches=GAMES.filter(([,pattern])=>pattern.test(String(source?.title||'')));
  if(titleMatches.length)return titleMatches.length===1?titleMatches[0][0]:null;
  const matches=GAMES.filter(([,pattern])=>pattern.test(text));
  return matches.length===1?matches[0][0]:null;
}

// YouTube Data API does not expose a reliable Shorts/long-form label for public
// search results. Compare length cohorts only; never present these as formats.
function durationBand(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds <= 3 * 60) return 'up_to_3_minutes';
  if (seconds <= 15 * 60) return '3_to_15_minutes';
  if (seconds <= 60 * 60) return '15_to_60_minutes';
  return 'over_60_minutes';
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function quantile(values, probability) {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(probability * sorted.length) - 1)];
}

function parseMarketViewCount(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!/^\d+$|^\d{1,3}(?:,\d{3})+$/.test(text)) return null;
  const count = Number(text.replace(/,/g, ''));
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function titlePhrases(title, game) {
  const gameWords = new Set(String(game || '').toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
  const words = String(title || '').toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const filtered = words.filter((word) => word.length >= 3 && !STOP_WORDS.has(word) && !gameWords.has(word));
  const phrases = new Set(filtered);
  for (let index = 0; index < filtered.length - 1; index += 1) {
    phrases.add(`${filtered[index]} ${filtered[index + 1]}`);
  }
  return phrases;
}

/**
 * Normalize recent competitor views by age, then shrink short-lived view spikes
 * toward the cohort median. This is an observed search-result sample, not demand.
 */
function summarizeMarketSamples(samples, { now = Date.now(), game = '', durationSeconds = null } = {}) {
  const targetDurationBand = durationBand(durationSeconds);
  const eligibleCandidates = (Array.isArray(samples) ? samples : []).filter((sample) => {
    if (!String(sample?.id || '').trim()) return false;
    const publishedAt = Date.parse(sample?.publishedAt || '');
    const views = parseMarketViewCount(sample?.viewCount);
    const sampleDurationBand = durationBand(sample?.durationSeconds);
    return Number.isFinite(publishedAt) && publishedAt <= now && views !== null &&
      (!targetDurationBand || sampleDurationBand === targetDurationBand);
  });
  const seenVideoIds = new Set();
  const eligible = eligibleCandidates.filter((sample) => {
    const id = String(sample?.id || '').trim();
    if (seenVideoIds.has(id)) return false;
    seenVideoIds.add(id);
    return true;
  }).map((sample) => {
    // Use observed fractional age. The two-day Gamma-Poisson prior below keeps
    // videos published minutes ago from producing unbounded daily-rate spikes.
    const ageDays = Math.max(MIN_MARKET_SAMPLE_AGE_DAYS,
      (now - Date.parse(sample.publishedAt)) / DAY_MS);
    const viewCount = parseMarketViewCount(sample.viewCount);
    return { ...sample, ageDays, rawViewsPerDay: viewCount / ageDays, viewCount };
  });
  if (!eligible.length) return { metrics: { sampleCount: 0 }, terms: [], samples: [] };

  const rawRatesByChannel = new Map();
  for (const sample of eligible) {
    const channelId = String(sample.channelId || '').trim();
    if (!channelId) continue;
    const rates = rawRatesByChannel.get(channelId) || [];
    rates.push(sample.rawViewsPerDay);
    rawRatesByChannel.set(channelId, rates);
  }
  const creatorRawRates = [...rawRatesByChannel.values()].map((rates) => median(rates));
  const priorViewsPerDay = median(creatorRawRates.length
    ? creatorRawRates : eligible.map((sample) => sample.rawViewsPerDay));
  const smoothed = eligible.map((sample) => ({ ...sample,
    smoothedViewsPerDay: (sample.viewCount + priorViewsPerDay * VELOCITY_PRIOR_DAYS) /
      (sample.ageDays + VELOCITY_PRIOR_DAYS)
  }));
  const velocitiesByChannel = new Map();
  for (const sample of smoothed) {
    const channelId = String(sample.channelId || '').trim();
    if (!channelId) continue;
    const rates = velocitiesByChannel.get(channelId) || [];
    rates.push(sample.smoothedViewsPerDay);
    velocitiesByChannel.set(channelId, rates);
  }
  const creatorVelocities = [...velocitiesByChannel.values()].map((rates) => median(rates));
  const velocities = creatorVelocities.length ? creatorVelocities : smoothed.map((sample) => sample.smoothedViewsPerDay);
  const center = median(velocities);
  const mad = median(velocities.map((velocity) => Math.abs(velocity - center)));
  const sampleCount = smoothed.length;
  const distinctChannelCount = new Set(smoothed.map((sample) => String(sample.channelId || '').trim()).filter(Boolean)).size;
  const positiveViewChannelCount = new Set(smoothed.filter((sample) => sample.viewCount > 0)
    .map((sample) => String(sample.channelId || '').trim()).filter(Boolean)).size;
  // Distinct channels, not video rows, set the effective support. Repeated uploads
  // by one creator are correlated observations and must not inflate confidence.
  const confidence = (distinctChannelCount / (distinctChannelCount + 5)) /
    (1 + mad / Math.max(1, center));
  const weightedTerms = new Map();
  for (const sample of smoothed) {
    const channelId = String(sample.channelId || '').trim();
    for (const phrase of titlePhrases(sample.title, game)) {
      const entry = weightedTerms.get(phrase) || { documents: 0, channels: new Set(), positiveChannels: new Set() };
      entry.documents += 1;
      if (channelId) {
        entry.channels.add(channelId);
        if (sample.viewCount > 0) entry.positiveChannels.add(channelId);
      }
      weightedTerms.set(phrase, entry);
    }
  }
  const terms = [...weightedTerms.entries()].map(([phrase, entry]) => {
    const channelCount = entry.channels.size;
    const positiveChannelCount = entry.positiveChannels.size;
    const support = channelCount / (channelCount + 2);
    const inverseDocumentFrequency = 1 + Math.log((distinctChannelCount + 1) / (channelCount + 1));
    // Rank repeated title phrases by channel-level recurrence and positive-view
    // coverage only. Do not imply that a phrase causes higher views: the search
    // sample is selected and correlated, and it has no untreated control group.
    return { phrase, sampleCount: entry.documents, channelCount, positiveChannelCount,
      score: Number((support * inverseDocumentFrequency * (positiveChannelCount / Math.max(1, channelCount))).toFixed(4)) };
  }).filter((term) => term.sampleCount >= MIN_REPEATED_PHRASE_DOCUMENTS &&
    term.channelCount >= MIN_REPEATED_PHRASE_CHANNELS && term.positiveChannelCount >= 2)
    .sort((left, right) => right.score - left.score || left.phrase.localeCompare(right.phrase)).slice(0, 8);
  // This is an evidence gate, not a statistical significance claim. Search
  // result samples are a small, selected market snapshot, not search volume.
  const marketPhraseEligible = targetDurationBand !== null && sampleCount >= MIN_MARKET_PHRASE_SAMPLE_COUNT &&
    distinctChannelCount >= MIN_MARKET_CHANNEL_COUNT && positiveViewChannelCount >= MIN_POSITIVE_VIEW_CHANNEL_COUNT &&
    confidence >= MIN_MARKET_PHRASE_CONFIDENCE && terms.length > 0;
  const marketPhraseReason = !targetDurationBand ? 'target_duration_unavailable' :
    sampleCount < MIN_MARKET_PHRASE_SAMPLE_COUNT ? 'too_few_comparable_samples' :
      distinctChannelCount < MIN_MARKET_CHANNEL_COUNT ? 'too_few_distinct_channels' :
        positiveViewChannelCount < MIN_POSITIVE_VIEW_CHANNEL_COUNT ? 'too_few_positive_view_channels' :
          confidence < MIN_MARKET_PHRASE_CONFIDENCE ? 'weak_sample_consistency' :
            terms.length === 0 ? 'no_repeated_phrase_support' : null;

  const ranked = smoothed.sort((left, right) => right.smoothedViewsPerDay - left.smoothedViewsPerDay ||
    right.viewCount - left.viewCount).filter((sample, index, sorted) => {
      const channelId = String(sample.channelId || '').trim();
      return !channelId || sorted.findIndex((item) => String(item.channelId || '').trim() === channelId) === index;
    }).slice(0, 5).map(({ id, title, publishedAt, viewCount,
    durationSeconds, rawViewsPerDay, smoothedViewsPerDay }) => ({ id, title, publishedAt, viewCount,
    durationSeconds,
    estimatedViewsPerDay: Math.round(rawViewsPerDay), smoothedViewsPerDay: Math.round(smoothedViewsPerDay),
    velocityIndex: Number((100 * smoothedViewsPerDay / Math.max(1, center)).toFixed(1)) }));
  return {
    metrics: {
      sampleCount,
      distinctChannelCount,
      positiveViewChannelCount,
      durationBand: targetDurationBand,
      comparisonBasis: targetDurationBand ? 'same_game_and_duration_band' : 'same_game_only',
      priorDays: VELOCITY_PRIOR_DAYS,
      priorViewsPerDay: Number(priorViewsPerDay.toFixed(1)),
      medianViewsPerDay: Number(center.toFixed(1)),
      p90ViewsPerDay: Number(quantile(velocities, 0.9).toFixed(1)),
      medianAbsoluteDeviation: Number(mad.toFixed(1)),
      confidenceSemantics: 'heuristic_channel_adjusted_stability_score_not_probability_or_significance',
      confidence: Number(confidence.toFixed(3)),
      phraseSuggestionsEligible: marketPhraseEligible,
      phraseSuggestionReason: marketPhraseReason
    },
    terms: marketPhraseEligible ? terms : [],
    samples: ranked,
    competitorInsights: summarizeCompetitorOutliers(smoothed, targetDurationBand)
  };
}

// Research-only ranking from an already validated public search cohort.
// A selected search sample is not the creator's full upload history.
function summarizeCompetitorOutliers(samples, targetDurationBand) {
  if (!targetDurationBand) return { basis: 'same_channel_selected_search_cohort', eligible: 0, outliers: [] };
  const groups = new Map();
  for (const row of samples) {
    const channel = String(row.channelId || '').trim();
    if (!channel || row.ageDays < 1 || durationBand(row.durationSeconds) !== targetDurationBand) continue;
    const group = groups.get(channel) || [];
    group.push(row);
    groups.set(channel, group);
  }
  const scored = [];
  for (const [channelId, group] of groups) {
    for (const row of group) {
      const peers = group.filter(peer => peer.id !== row.id &&
        peer.ageDays >= row.ageDays / 2 && peer.ageDays <= row.ageDays * 2);
      if (peers.length < 3 || peers.filter(peer => peer.viewCount > 0).length < 3) continue;
      const baseline = median(peers.map(peer => peer.rawViewsPerDay));
      if (baseline < 1) continue;
      const ratio = row.rawViewsPerDay / baseline;
      if (!Number.isFinite(ratio)) continue;
      scored.push({ id: row.id, channelId, title: row.title,
        peerCount: peers.length, relativeVelocity: Number(ratio.toFixed(3)),
        lifetimeAverageViewsPerHour: Number((row.rawViewsPerDay / 24).toFixed(2)) });
    }
  }
  return { basis: 'same_channel_selected_search_cohort',
    semantics: 'lifetime_average_velocity_not_current_vph_or_channel_wide_outlier_score',
    eligible: scored.length,
    outliers: scored.filter(row => row.relativeVelocity >= 2)
      .sort((a,b) => b.relativeVelocity-a.relativeVelocity || a.id.localeCompare(b.id)).slice(0,10) };
}

function createSeoMarket({ store, youtube, env = process.env, logger = console, now = Date.now }) {
  const enabled = env.SEO_MARKET_RESEARCH === 'true';
  const hasStore = typeof store.getSeoMarketSnapshot === 'function' &&
    typeof store.saveSeoMarketSnapshot === 'function' &&
    typeof store.getSeoMarketBudget === 'function' && typeof store.saveSeoMarketBudget === 'function';
  let refreshing = false;
  let retryAfter = 0;
  let dailyQuotaBlockedUntil = 0;
  const authCooldownMs = 6 * 60 * 60 * 1000;

  async function applyCooldown(error) {
    // A local reservation denial is not a Google quota exhaustion signal.
    // Respect its actual retry boundary rather than retrying every five minutes.
    if (error?.code === 'AMAANA_LOCAL_QUOTA_RESERVE') {
      const retryAt = Number(error.localQuotaRetryAt);
      if (Number.isFinite(retryAt) && retryAt > now()) {
        retryAfter = Math.max(retryAfter, retryAt);
        return;
      }
    }
    const quotaBlock = error?.youtubeDataApiQuotaBlock ||
      (isYouTubeQuotaError(error) ? await recordYouTubeDataApiQuotaBlock(store, error, now()) : null);
    if (quotaBlock) {
      dailyQuotaBlockedUntil = quotaBlock.blockedUntil;
      retryAfter = quotaBlock.blockedUntil;
      if (typeof store.getSeoSyncState === 'function' && typeof store.saveSeoSyncState === 'function') {
        try {
          const state = await store.getSeoSyncState();
          await store.saveSeoSyncState({ ...state,
            youtubeDataApiBlockedUntil: new Date(dailyQuotaBlockedUntil).toISOString(),
            youtubeDataApiBlockReason: quotaBlock.reason });
        } catch (saveError) {
          logger.warn?.(`SEO market quota cooldown could not be persisted: ${saveError.message}`);
        }
      }
      return;
    }
    retryAfter = now() + (isYouTubeAuthorizationError(error) ? authCooldownMs : 5 * 60 * 1000);
  }

  async function research(source, { cacheOnly = false } = {}) {
    if (!enabled || !hasStore ||
        typeof youtube.recentGameVideos !== 'function') return null;
    const game = detectGame(source);
    const targetDurationBand = durationBand(source?.durationSeconds);
    if (!game || !targetDurationBand) return null;
    // Quota and transport backoff stop new API calls, not fresh local evidence.
    const cached = await store.getSeoMarketSnapshot(game);
    const observedAt = Date.parse(cached?.observedAt || '');
    const age = now() - observedAt;
    if (Number.isFinite(age) && age >= 0 && age < DAY_MS) {
      if (!Array.isArray(cached.rawSamples)) return null;
      const summary = summarizeMarketSamples(cached.rawSamples.filter(item =>
        item?.channelId !== source.channelId), { now: observedAt, game,
        durationSeconds: source.durationSeconds });
      return summary.metrics.sampleCount ? { ...cached, ...summary } : null;
    }
    if (cacheOnly || now() < retryAfter) return null;
    const quotaBlock = await getYouTubeDataApiQuotaBlock(store, now());
    if (quotaBlock) {
      dailyQuotaBlockedUntil = quotaBlock.blockedUntil;
      retryAfter = quotaBlock.blockedUntil;
      return null;
    }
    const today = youtubeQuotaDate(now());
    const budget = await store.getSeoMarketBudget();
    const used = budget?.date === today ? budget.used || 0 : 0;
    if (used >= 3) return null;
    await store.saveSeoMarketBudget({ date: today, used: used + 1 });
    try {
      const examples = await callYouTubeDataApi(store, () => youtube.recentGameVideos(game), now());
      const cohort = examples.filter((item) => item.channelId !== source.channelId);
      const rawSamples = cohort.filter((item) => durationBand(item.durationSeconds) !== null)
        .slice(0, 50);
      const summary = summarizeMarketSamples(rawSamples, { now: now(), game,
        durationSeconds: source.durationSeconds });
      const snapshot = { game, query: `${game} gameplay`, observedAt: new Date(now()).toISOString(),
        windowDays: 7, sampleDesign: ['publishedAt', 'viewCount', 'durationSeconds'],
        viewMetricSemantics: { metric: 'public_views', definitionSince: '2026-08-24' },
        rawSamples, ...summary };
      await store.saveSeoMarketSnapshot(game, { ...snapshot, ...summary, rawSamples });
      retryAfter = 0;
      logger.info?.(`SEO market snapshot ${game}: ${snapshot.metrics.sampleCount} recent public search examples; ` +
        `durationBand=${snapshot.metrics.durationBand}, medianVelocity=${snapshot.metrics.medianViewsPerDay}, ` +
        `confidence=${snapshot.metrics.confidence}, phrasesEligible=${snapshot.metrics.phraseSuggestionsEligible}; ` +
        JSON.stringify(snapshot.samples.slice(0, 2)));
      return snapshot.samples.length ? snapshot : null;
    } catch (error) {
      await applyCooldown(error);
      logger.warn?.(`SEO market sample ${game} unavailable: ${error.message}`);
      return null;
    }
  }

  function schedule() {
    if (!enabled || !hasStore || refreshing || now() < retryAfter) return;
    refreshing = true;
    setImmediate(async () => {
      try {
        if (typeof store.getSeoSyncState === 'function') {
          const sharedBlock = await getYouTubeDataApiQuotaBlock(store, now());
          if (sharedBlock) {
            dailyQuotaBlockedUntil = sharedBlock.blockedUntil;
            retryAfter = sharedBlock.blockedUntil;
            return;
          }
          const state = await store.getSeoSyncState();
          const blockedUntil = Date.parse(state?.youtubeDataApiBlockedUntil || '');
          if (Number.isFinite(blockedUntil) && blockedUntil > now()) {
            dailyQuotaBlockedUntil = blockedUntil;
            retryAfter = blockedUntil;
            return;
          }
        }
        // Determine whether any refresh is actually necessary before making
        // even an owner-channel lookup. An exhausted research budget is also
        // a local stop; never spend identity quota to discover that fact.
        const candidates = [];
        const at = now();
        for (const game of researchSeedGames(at)) {
          const cached = await store.getSeoMarketSnapshot(game);
          const age = at - Date.parse(cached?.observedAt || '');
          if (!Number.isFinite(age) || age < 0 || age >= DAY_MS) candidates.push(game);
        }
        if (!candidates.length) return;
        const budget = await store.getSeoMarketBudget();
        const used = budget?.date === youtubeQuotaDate(at) ? budget.used || 0 : 0;
        if (used >= 3) return;
        if (!await youtube.isConnected()) return;
        const channel = await callYouTubeDataApi(store, () => youtube.ownedChannel(), now());
        await callYouTubeDataApi(store, () => youtube.assertTargetChannel(channel.id), now());
        for (const game of candidates) {
          if (now() < retryAfter) break;
          // Seed the per-game cache with a representative duration cohort while
          // retaining raw, duration-stamped examples for later target matching.
          await research({ title: game, privacyStatus: 'public', channelId: channel.id,
            durationSeconds: 15 * 60 });
        }
      } catch (error) {
        await applyCooldown(error);
        logger.warn?.(`SEO market refresh unavailable: ${error.message}`);
      } finally { refreshing = false; }
    });
  }

  return { enabled, research, schedule, resetBackoff: () => { retryAfter = 0; },
    getQuotaBlockedUntil: () => dailyQuotaBlockedUntil };
}

module.exports = { detectGame, durationBand, median, quantile, summarizeMarketSamples, createSeoMarket, researchSeedGames };
