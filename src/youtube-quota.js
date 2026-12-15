'use strict';

const TIME_ZONE = 'America/Los_Angeles';
const dateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});
const quotaBlockCache = new WeakMap();
const quotaBlockCheckedAt = new WeakMap();
const EMPTY_CACHE_TTL_MS = 1000;

function dateParts(timestamp) {
  const value = Object.fromEntries(dateFormatter.formatToParts(new Date(timestamp))
    .filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
  return {
    year: Number(value.year), month: Number(value.month), day: Number(value.day),
    hour: Number(value.hour), minute: Number(value.minute), second: Number(value.second)
  };
}

function youtubeQuotaDate(timestamp = Date.now()) {
  const { year, month, day } = dateParts(timestamp);
  return [String(year).padStart(4, '0'), String(month).padStart(2, '0'),
    String(day).padStart(2, '0')].join('-');
}

function zoneOffset(timestamp) {
  const parts = dateParts(timestamp);
  const zonedAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day,
    parts.hour, parts.minute, parts.second);
  return zonedAsUtc - Math.floor(timestamp / 1000) * 1000;
}

function nextYoutubeQuotaReset(timestamp = Date.now()) {
  const { year, month, day } = dateParts(timestamp);
  const nextLocalMidnightAsUtc = Date.UTC(year, month - 1, day + 1);
  const firstEstimate = nextLocalMidnightAsUtc - zoneOffset(timestamp);
  // Recalculate at the estimated reset so a daylight-saving transition is handled.
  return nextLocalMidnightAsUtc - zoneOffset(firstEstimate);
}

function youtubeErrorText(error) {
  const apiError = error?.response?.data?.error || {};
  const apiDetails = typeof apiError === 'string' ? apiError : [
    apiError.status, apiError.message,
    ...(Array.isArray(apiError.errors) ? apiError.errors.map((item) => item?.reason) : [])
  ];
  return [...apiDetails, error?.response?.data?.error_description, error?.status,
    error?.code, error?.message].filter(Boolean).join(' ').toLowerCase();
}

function isYouTubeDailyQuotaError(error) {
  const text = youtubeErrorText(error);
  return /quotaexceeded|dailylimitexceeded|daily\s+quota|quota.{0,160}exceed(?:ed|s)?|exceed(?:ed|s)?.{0,160}quota/.test(text);
}

function isYouTubeQuotaError(error) {
  return error?.code === 'YOUTUBE_DATA_API_QUOTA_PAUSED' || isYouTubeDailyQuotaError(error) ||
    /ratelimitexceeded|userratelimitexceeded|resourceexhausted/.test(youtubeErrorText(error));
}

function youtubeQuotaRetryAt(error, timestamp = Date.now()) {
  if(error?.code==='YOUTUBE_DATA_API_QUOTA_PAUSED')return normalizedQuotaBlock(error.youtubeDataApiQuotaBlock,timestamp)?.blockedUntil||null;
  return isYouTubeDailyQuotaError(error)
    ? nextYoutubeQuotaReset(timestamp)
    : isYouTubeQuotaError(error) ? timestamp + 5 * 60 * 1000 : null;
}

function normalizedQuotaBlock(value, timestamp = Date.now()) {
  const raw = value?.blockedUntil ?? value?.youtubeDataApiBlockedUntil;
  const blockedUntil = typeof raw === 'number' ? raw : Date.parse(raw || '');
  if (!Number.isFinite(blockedUntil) || blockedUntil <= timestamp) return null;
  return {
    blockedUntil,
    reason: String(value?.reason || value?.youtubeDataApiBlockReason ||
      'YouTube Data API quota or rate limit reached').slice(0, 180)
  };
}

function laterQuotaBlock(left, right) {
  if (!left) return right;
  if (!right) return left;
  return right.blockedUntil > left.blockedUntil ? right : left;
}

async function readStoredQuotaBlock(store) {
  if (typeof store?.getYoutubeDataApiQuotaBlock === 'function') {
    return store.getYoutubeDataApiQuotaBlock();
  }
  if (typeof store?.getSeoSyncState === 'function') return store.getSeoSyncState();
  return null;
}

async function getYouTubeDataApiQuotaBlock(store, timestamp = Date.now()) {
  if (!store || (typeof store !== 'object' && typeof store !== 'function')) return null;
  const cached = normalizedQuotaBlock(quotaBlockCache.get(store), timestamp);
  if (cached) return cached;
  quotaBlockCache.delete(store);
  const checkedAt = quotaBlockCheckedAt.get(store);
  if (Number.isFinite(checkedAt) && timestamp >= checkedAt &&
      timestamp - checkedAt < EMPTY_CACHE_TTL_MS) return null;
  const persisted = normalizedQuotaBlock(await readStoredQuotaBlock(store), timestamp);
  // A sibling may have published a quota stop while storage was being read.
  const effective = laterQuotaBlock(persisted, normalizedQuotaBlock(quotaBlockCache.get(store), timestamp));
  quotaBlockCheckedAt.set(store, timestamp);
  if (effective) quotaBlockCache.set(store, effective);
  return effective;
}

async function isYouTubeDataApiBlocked(store, timestamp = Date.now()) {
  return Boolean(await getYouTubeDataApiQuotaBlock(store, timestamp));
}

function quotaPauseError(block) {
  const error = new Error('YouTube Data API paused until ' + new Date(block.blockedUntil).toISOString());
  error.code = 'YOUTUBE_DATA_API_QUOTA_PAUSED';
  error.status = 429;
  error.youtubeDataApiQuotaBlock = block;
  return error;
}

async function recordYouTubeDataApiQuotaBlock(store, errorOrRetryAt, timestamp = Date.now()) {
  const retryAt = typeof errorOrRetryAt === 'number'
    ? errorOrRetryAt : youtubeQuotaRetryAt(errorOrRetryAt, timestamp);
  if (!Number.isFinite(retryAt) || retryAt <= timestamp) return null;
  const proposed = {
    blockedUntil: retryAt,
    reason: typeof errorOrRetryAt === 'number'
      ? 'YouTube Data API quota or rate limit reached'
      : isYouTubeDailyQuotaError(errorOrRetryAt)
        ? 'YouTube Data API daily quota exceeded'
        : 'YouTube Data API rate limit reached'
  };
  const cached = store && (typeof store === 'object' || typeof store === 'function')
    ? normalizedQuotaBlock(quotaBlockCache.get(store), timestamp) : null;
  let block = laterQuotaBlock(cached, proposed);
  if (store && (typeof store === 'object' || typeof store === 'function')) {
    // Publish the in-process pause before awaiting storage so sibling workers stop too.
    quotaBlockCache.set(store, block);
    quotaBlockCheckedAt.set(store, timestamp);
  }

  let persisted = false;
  let persistenceError = null;
  try {
    if (typeof store?.saveYoutubeDataApiQuotaBlock === 'function') {
      const saved = await store.saveYoutubeDataApiQuotaBlock({
        blockedUntil: new Date(block.blockedUntil).toISOString(), reason: block.reason
      });
      block = laterQuotaBlock(block, normalizedQuotaBlock(saved, timestamp));
      persisted = true;
    } else if (typeof store?.saveSeoSyncState === 'function') {
      const state = typeof store.getSeoSyncState === 'function'
        ? await store.getSeoSyncState() : {};
      block = laterQuotaBlock(block, normalizedQuotaBlock(state, timestamp));
      await store.saveSeoSyncState({ ...state,
        youtubeDataApiBlockedUntil: new Date(block.blockedUntil).toISOString(),
        youtubeDataApiBlockReason: block.reason
      });
      persisted = true;
    }
  } catch (error) {
    persistenceError = error;
  }
  if (store && (typeof store === 'object' || typeof store === 'function')) {
    // A slower short-rate-limit save must never replace a newer daily stop.
    block = laterQuotaBlock(block, normalizedQuotaBlock(quotaBlockCache.get(store), timestamp));
    quotaBlockCache.set(store, block);
    quotaBlockCheckedAt.set(store, timestamp);
  }
  return { ...block, persisted, ...(persistenceError ? { persistenceError } : {}) };
}

async function callYouTubeDataApi(store, operation, timestamp = Date.now()) {
  if (typeof operation !== 'function') throw new TypeError('A YouTube Data API operation is required');
  const activeBlock = await getYouTubeDataApiQuotaBlock(store, timestamp);
  if (activeBlock) throw quotaPauseError(activeBlock);
  try {
    return await operation();
  } catch (error) {
    if (isYouTubeQuotaError(error)) {
      const block = await recordYouTubeDataApiQuotaBlock(store, error, timestamp);
      if (block) {
        try { error.youtubeDataApiQuotaBlock = block; } catch {}
        if (block.persistenceError) {
          try { error.youtubeDataApiQuotaPersistenceError = block.persistenceError; } catch {}
        }
      }
    }
    throw error;
  }
}

// Current published default method costs; project-specific limits and HTTP retries
// are not observable here. Never log video IDs, request payloads or tokens.
const METHOD_COSTS=Object.freeze({
 'videos.list':1,'videos.insert':1,'videos.update':50,'videos.delete':50,
 'channels.list':1,'channels.update':50,'playlistItems.list':1,'playlistItems.insert':50,'playlistItems.update':50,'playlistItems.delete':50,
 'playlists.list':1,'playlists.insert':50,'playlists.update':50,'playlists.delete':50,
 'captions.list':50,'captions.download':200,'captions.insert':400,'captions.update':450,'captions.delete':50,
 'thumbnails.set':50,'search.list':1,'liveBroadcasts.list':1,'liveBroadcasts.update':1,
 'liveBroadcasts.insert':1,'liveBroadcasts.bind':1,'liveBroadcasts.transition':1,
 'liveStreams.list':1,'liveStreams.insert':1,'liveStreams.update':1,'liveStreams.delete':1
});
// Local ceiling is not a Google quota guarantee. Retain any actual global pause.
const QUOTA_LIMITS=Object.freeze({general:10000,search:100,upload:100});
const {AsyncLocalStorage}=require('node:async_hooks');
const botQuotaContext=new AsyncLocalStorage();
const botDenialCache=new WeakMap();
const BOT_QUOTA_SCOPES=Object.freeze(['unattributed','owner_preview','approved_publication','market','grove','creator_tags','sakura','seo','monetization','short_views','highlight_batch','clip_upload','offline','hana','cloud_intake','cloud_publication','pippin','bloom','orbit','shorts_channel','quick_remix']);
function validateBotQuotaScope(bot){
 if(!BOT_QUOTA_SCOPES.includes(bot))throw Error('Invalid YouTube quota worker scope');
 return bot;
}
function botQuotaLimit(bucket){
 const limit=QUOTA_LIMITS[bucket];
 if(!limit)throw Error('Unknown quota bucket');
 return Math.floor(limit*0.3);
}
function withBotQuota(bot,operation){
 validateBotQuotaScope(bot);
 if(typeof operation!=='function')throw TypeError('Quota scoped operation required');
 return botQuotaContext.run(bot,operation);
}
// Explicit dependency injection keeps parallel workers isolated. Child
// workers use their own facade rather than inheriting the caller's budget.
function scopedYouTubeClient(client,bot){
 validateBotQuotaScope(bot);
 return Object.fromEntries(Object.entries(client).map(([name,value])=>
  [name,typeof value==='function'?function(...args){return withBotQuota(bot,()=>value.apply(client,args));}:value]));
}
function quotaAdmissionLimit(bucket,priority=false){
 const limit=QUOTA_LIMITS[bucket];
 if(!limit)throw new Error('Unknown quota bucket');
 return priority?limit:Math.floor(limit*0.7);
}
const PLAYLIST_MUTATIONS=Object.freeze(['playlistItems.insert','playlistItems.update','playlistItems.delete','playlists.insert','playlists.update','playlists.delete']);
function playlistQuotaLane(method,bucket,limit){
 if(bucket!=='general'||limit>7000||!PLAYLIST_MUTATIONS.includes(method))return null;
 return {methods:[...PLAYLIST_MUTATIONS],maxUnits:1200,globalCutoff:4500};
}
function instrumentYouTubeDataApi(client,store,{now=Date.now,logger=console,priority=false}={}){
 for(const [method,units] of Object.entries(METHOD_COSTS)){
  const [resource,name]=method.split('.'),target=client[resource];
  if(typeof target?.[name]!=='function')continue;
  const original=target[name].bind(target);
  target[name]=async(...args)=>callYouTubeDataApi(store,async()=>{
   const bucket=method==='search.list'?'search':method==='videos.insert'?'upload':'general';
   if(typeof store.reserveYoutubeQuotaAttempt==='function'){
    // Reject on persistence errors rather than consume untracked quota.
    const bot=botQuotaContext.getStore();
    const timestamp=now(),date=youtubeQuotaDate(timestamp);
    const botKey=(bot||'unattributed')+':'+bucket;
    let cached=botDenialCache.get(store);
    if(!cached||cached.date!==date){cached={date,denials:new Map()};botDenialCache.set(store,cached);}
    // A rejected cost bounds future admission for this bot and bucket, not
    // unrelated bots or cheaper reads. Counters only increase within a day.
    const deniedCost=cached.denials.get(botKey);
    const args=[date,method,bucket,units,quotaAdmissionLimit(bucket,priority)];
    if(bot)args.push(bot);
    const admission=Number.isSafeInteger(deniedCost)&&units>=deniedCost
      ?{admitted:false,reason:'bot_lane_reserve'}
      :await store.reserveYoutubeQuotaAttempt(...args);
    if(!admission?.admitted){
     const error=new Error('Amaana '+bucket+' quota reserve reached; defer until the next quota window');
     error.code='AMAANA_LOCAL_QUOTA_RESERVE';error.status=429;
     error.localQuotaLane=admission?.reason==='playlist_lane_reserve'?'playlist':admission?.reason==='bot_lane_reserve'?'bot':null;
     if(error.localQuotaLane==='bot'){
      error.localQuotaBot=bot||'unattributed';
      cached.denials.set(botKey,Math.min(cached.denials.get(botKey)??Infinity,units));
     }
     error.localQuotaRetryAt=nextYoutubeQuotaReset(timestamp);throw error;
    }
   }else{
    try{await store.recordYoutubeQuotaAttempt?.(youtubeQuotaDate(now()),method,bucket,units);}
    catch{logger.warn?.('YouTube quota attempt accounting unavailable');}
   }
   return original(...args);
  },now());
 }
 return client;
}

module.exports = {
  youtubeQuotaDate, nextYoutubeQuotaReset,
  isYouTubeDailyQuotaError, isYouTubeQuotaError, youtubeQuotaRetryAt,
  getYouTubeDataApiQuotaBlock, isYouTubeDataApiBlocked,
  recordYouTubeDataApiQuotaBlock, callYouTubeDataApi, instrumentYouTubeDataApi, quotaAdmissionLimit, playlistQuotaLane,
  botQuotaLimit, validateBotQuotaScope, withBotQuota, scopedYouTubeClient
};
