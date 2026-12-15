'use strict';

const { isYouTubeAuthorizationError } = require('./channel-tags');
const { createChannelMonetizationInventory } = require('./channel-monetization-inventory');
const { callYouTubeDataApi, getYouTubeDataApiQuotaBlock,
  isYouTubeQuotaError, recordYouTubeDataApiQuotaBlock } = require('./youtube-quota');

function createMonetizationWorker({ store, youtube, env = process.env, logger = console }) {
  const enabled = env.YOUTUBE_PUBLIC_LIVE_MONETIZATION === 'true';
  const inventory = typeof store?.getMonetizationInventory === 'function' &&
    typeof store?.saveMonetizationInventory === 'function' && typeof youtube.uploadsPage === 'function' &&
    typeof youtube.videoMetadata === 'function' ? createChannelMonetizationInventory({ store, youtube,
      callApi: (operation) => callYouTubeDataApi(store, operation) }) : null;
  let running = false;
  let lastRun = 0;
  let authorizationBlocked = false;
  let localReserveUntil = 0;
  let lastResult = { enabled, checkedAt: null, publicBroadcasts: 0, enabledNow: 0,
    ineligible: 0, unknown: 0, alreadyOn: 0, authorizationBlocked: false, quotaBlocked: false,
    quotaBlockedUntil: null, errors: [] };

  function deferLocalReserve(error,result) {
    if(error?.code!=='AMAANA_LOCAL_QUOTA_RESERVE'||error.localQuotaLane||
      !/^Amaana general quota reserve reached/.test(String(error.message||''))||
      !Number.isFinite(error.localQuotaRetryAt)||error.localQuotaRetryAt<=Date.now())return false;
    localReserveUntil=Math.max(localReserveUntil,error.localQuotaRetryAt);
    result.localQuotaDeferred=true;
    result.localQuotaRetryAt=new Date(localReserveUntil).toISOString();
    logger.info?.('Public live monetization deferred by local general reserve until '+result.localQuotaRetryAt);
    return true;
  }

  async function run() {
    if (!enabled || running || authorizationBlocked || Date.now()<localReserveUntil) return { ...lastResult, authorizationBlocked };
    running = true;
    let existingBlock;
    try { existingBlock = await getYouTubeDataApiQuotaBlock(store); }
    catch (error) { running = false; throw error; }
    if (existingBlock) {
      running = false;
      lastResult = { ...lastResult, quotaBlocked: true,
        quotaBlockedUntil: new Date(existingBlock.blockedUntil).toISOString() };
      return { ...lastResult };
    }
    lastRun = Date.now();
    const result = { enabled, checkedAt: new Date().toISOString(), publicBroadcasts: 0,
      enabledNow: 0, ineligible: 0, unknown: 0, alreadyOn: 0, authorizationBlocked: false,
      quotaBlocked: false, quotaBlockedUntil: null, errors: [] };
    const enabledIds = [];
    try {
      if (!await youtube.isConnected()) {
        authorizationBlocked = true;
        result.errors.push('YouTube is not connected');
        logger.warn?.('Public live monetization scan paused; reconnect YouTube in the owner dashboard');
        return result;
      }
      const channel = await callYouTubeDataApi(store, () => youtube.ownedChannel());
      await callYouTubeDataApi(store, () => youtube.assertTargetChannel(channel.id));
      // Bloom reuses the existing owned-channel response; never add an API
      // request, bypass quota, or interrupt the monetization scan on DB error.
      if(typeof store?.recordGrowthSamples==='function'){
        const sample=require('./channel-growth-tracking').channelSample(channel);
        if(sample)try{
          const saved=await store.recordGrowthSamples(channel.id,[sample]);
          if(saved>0)logger.info?.(JSON.stringify({event:'amaana_bloom_channel_sample_saved',source:'monetization_existing_read',views:sample.views,subscribers:sample.subscribers,publicVideos:sample.publicVideos}));
        }catch{logger.warn?.('Bloom shared channel sample persistence unavailable');}
      }
      const broadcasts = await callYouTubeDataApi(store, () => youtube.listOwnedBroadcasts());
      for (const broadcast of broadcasts) {
        if (broadcast.snippet?.channelId !== channel.id ||
            broadcast.status?.privacyStatus !== 'public' ||
            !['created', 'ready', 'testing', 'live'].includes(broadcast.status?.lifeCycleStatus)) continue;
        result.publicBroadcasts += 1;
        if (broadcast.monetizationDetails?.adsMonetizationStatus === 'on') {
          result.alreadyOn += 1;
          continue;
        }
        if (broadcast.monetizationDetails?.eligibleForAdsMonetization === false) {
          result.ineligible += 1;
          continue;
        }
        if (broadcast.monetizationDetails?.eligibleForAdsMonetization !== true ||
            broadcast.monetizationDetails?.adsMonetizationStatus !== 'off') {
          result.unknown += 1;
          continue;
        }
        try {
          await callYouTubeDataApi(store, () => youtube.enablePublicBroadcastAds(broadcast));
          result.enabledNow += 1;
          enabledIds.push(broadcast.id);
          logger.info?.(`Ads enabled for eligible public YouTube broadcast ${broadcast.id}`);
        } catch (error) {
          if(deferLocalReserve(error,result))break;
          const apiError = error.response?.data?.error;
          const reason = apiError?.errors?.[0]?.reason;
          const detail = `${error.response?.status || error.code || ''} ${reason || ''} ${apiError?.message || error.message}`.trim();
          result.errors.push(`${broadcast.id}: ${detail.slice(0, 180)}`);
          const quotaBlock = error.youtubeDataApiQuotaBlock ||
            (isYouTubeQuotaError(error) ? await recordYouTubeDataApiQuotaBlock(store, error) : null);
          if (quotaBlock) {
            result.quotaBlocked = true;
            result.quotaBlockedUntil = new Date(quotaBlock.blockedUntil).toISOString();
            logger.warn?.('Public live monetization scan paused until ' + result.quotaBlockedUntil +
              ' after YouTube Data API quota limit');
            break;
          }
          if (isYouTubeAuthorizationError(error)) {
            authorizationBlocked = true;
            logger.warn?.('Public live monetization scan paused; reconnect YouTube in the owner dashboard');
            break;
          }
          logger.warn?.(`Public broadcast monetization ${broadcast.id} failed: ${detail.slice(0, 300)}; ` +
            `scheduledStart=${Boolean(broadcast.snippet?.scheduledStartTime)}, ` +
            `monitor=${Boolean(broadcast.contentDetails?.monitorStream)}`);
        }
      }
      logger.info?.(`Public live monetization scan: ${result.publicBroadcasts} public, ` +
        `${result.enabledNow} enabled, ${result.alreadyOn} already on, ${result.ineligible} ineligible, ${result.unknown} unknown`);
      if (inventory && !authorizationBlocked && !result.quotaBlocked && !result.localQuotaDeferred) {
        try {
          const coverage = await inventory.step(channel, broadcasts, enabledIds);
          if (coverage) logger.info?.('Channel monetization coverage: ' + JSON.stringify(coverage));
        }
        catch (error) {
          if(deferLocalReserve(error,result))return result;
          if (isYouTubeAuthorizationError(error)) authorizationBlocked = true;
          logger.warn?.('Channel monetization inventory paused; see owner dashboard');
        }
      }
      return result;
    } catch (error) {
      if(deferLocalReserve(error,result))return result;
      result.errors.push(String(error.message).slice(0, 180));
      const quotaBlock = error.youtubeDataApiQuotaBlock ||
        (isYouTubeQuotaError(error) ? await recordYouTubeDataApiQuotaBlock(store, error) : null);
      if (quotaBlock) {
        result.quotaBlocked = true;
        result.quotaBlockedUntil = new Date(quotaBlock.blockedUntil).toISOString();
        logger.warn?.('Public live monetization scan paused until ' + result.quotaBlockedUntil +
          ' after YouTube Data API quota limit');
      } else if (isYouTubeAuthorizationError(error)) {
        authorizationBlocked = true;
        logger.warn?.('Public live monetization scan paused; reconnect YouTube in the owner dashboard');
      } else {
        logger.warn?.(`Public live monetization scan failed: ${error.message}`);
      }
      return result;
    } finally {
      result.authorizationBlocked = authorizationBlocked;
      lastResult = result;
      running = false;
    }
  }

  function schedule(force = false) {
    if (!enabled || running || authorizationBlocked || Date.now()<localReserveUntil || !force && Date.now() - lastRun < 5 * 60 * 1000) return;
    setImmediate(() => { run().catch((error) => logger.warn?.('Live monetization failed:', error.message)); });
  }

  function resumeAfterYouTubeReconnect() {
    authorizationBlocked = false;
    lastRun = 0;
    schedule(true);
  }

  function status() { return { ...lastResult, authorizationBlocked, running }; }
  async function inventoryStatus() { return inventory ? inventory.status() : null; }
  async function studioQueue(options) { return inventory ? inventory.studioQueue(options) : null; }
  function requestFullScan() {
    if (!enabled || !inventory) return false;
    inventory.requestFullScan();
    schedule(true);
    return true;
  }
  return { run, schedule, resumeAfterYouTubeReconnect, status, inventoryStatus, studioQueue, requestFullScan };
}

module.exports = { createMonetizationWorker };
