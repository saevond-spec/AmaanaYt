const fs = require('fs');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const store = require('./store');
const { requireArchivedTwitchVod } = require('./highlight-validation');

const OAUTH_BASE = 'https://id.twitch.tv/oauth2';
const HELIX_BASE = 'https://api.twitch.tv/helix';
// Observed in Twitch's authenticated Get Clips Download response. Keep this host exact.
const TRUSTED_CLIP_DOWNLOAD_HOSTS = new Set(['d1ndex63qxojbr.cloudfront.net']);
const SCOPES = ['channel:manage:clips'];
const BROADCAST_SCOPE = 'channel:manage:broadcast';
const requestedScopes = (broadcast = false) => broadcast ? [...SCOPES,BROADCAST_SCOPE] : [...SCOPES];
const DEFAULT_ARCHIVED_VOD_PAGE_SIZE = 100;
const DEFAULT_ARCHIVED_VOD_MAX_PAGES = 5;
const MAX_ARCHIVED_VOD_PAGES = 10;
let lastValidatedAt = 0;

function isConfigured() {
  return Boolean(process.env.TWITCH_CLIENT_ID && process.env.TWITCH_CLIENT_SECRET);
}

function requireConfigured() {
  if (!isConfigured()) throw new Error('Twitch OAuth is not configured yet');
}

function redirectUri() {
  return new URL('/oauth/twitch/callback', process.env.BASE_URL).toString();
}

function authorizationUrl(state, {broadcast=false}={}) {
  requireConfigured();
  const url = new URL(`${OAUTH_BASE}/authorize`);
  url.search = new URLSearchParams({
    client_id: process.env.TWITCH_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: requestedScopes(broadcast).join(' '),
    state,
    force_verify: 'true'
  }).toString();
  return url.toString();
}

async function tokenRequest(parameters) {
  requireConfigured();
  const body = new URLSearchParams({
    client_id: process.env.TWITCH_CLIENT_ID,
    client_secret: process.env.TWITCH_CLIENT_SECRET,
    ...parameters
  });
  const response = await fetch(`${OAUTH_BASE}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(30000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.message || payload.error || `Twitch OAuth failed (${response.status})`);
  return payload;
}

function withExpiry(tokens, current = {}) {
  return {
    ...current,
    ...tokens,
    refresh_token: tokens.refresh_token || current.refresh_token,
    expires_at: Date.now() + Math.max(0, Number(tokens.expires_in || 0) - 60) * 1000
  };
}

async function exchangeCode(code, {broadcast=false,expectedOwnerId=null}={}) {
  const tokens = withExpiry(await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri()
  }));
  const validation=await validateToken(tokens.access_token);
  const scopes=Array.isArray(validation.scopes)?validation.scopes:[];
  if(!validation.user_id||expectedOwnerId&&String(validation.user_id)!==String(expectedOwnerId))throw Error('Twitch authorization belongs to a different broadcaster');
  if(requestedScopes(broadcast).some(scope=>!scopes.includes(scope)))throw Error('Twitch did not grant all requested permissions; existing connection preserved');
  const verified={...tokens,scope:scopes,user_id:String(validation.user_id)};
  await store.saveTwitchTokens(verified);
  return verified;
}

async function refreshTokens(current) {
  if (!current.refresh_token) throw new Error('Twitch authorization expired; reconnect Twitch');
  const refreshed = withExpiry(await tokenRequest({
    grant_type: 'refresh_token',
    refresh_token: current.refresh_token
  }), current);
  await store.saveTwitchTokens(refreshed);
  lastValidatedAt = 0;
  return refreshed;
}

async function validateToken(token) {
  const response = await fetch(`${OAUTH_BASE}/validate`, {
    headers: { authorization: `OAuth ${token}` },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    const error = new Error('Twitch authorization is no longer valid');
    error.status = response.status;
    throw error;
  }
  const validation = await response.json();
  if (validation.client_id !== process.env.TWITCH_CLIENT_ID) throw new Error('Twitch token belongs to a different application');
  lastValidatedAt = Date.now();
  return validation;
}

async function accessToken() {
  let current = await store.getTwitchTokens();
  if (!current?.access_token) throw new Error('Twitch is not connected');
  if (current.expires_at && current.expires_at <= Date.now()) current = await refreshTokens(current);
  if (Date.now() - lastValidatedAt > 60 * 60 * 1000) {
    try {
      const validation = await validateToken(current.access_token);
      const updated = { ...current, scope:Array.isArray(validation.scopes)?validation.scopes:[],user_id:String(validation.user_id||''),expires_at: Date.now() + Number(validation.expires_in || 0) * 1000 };
      await store.saveTwitchTokens(updated);
      current = updated;
    } catch (error) {
      if (error.status !== 401) throw error;
      current = await refreshTokens(current);
      await validateToken(current.access_token);
    }
  }
  return current.access_token;
}

async function helix(pathname, { method = 'GET', query, body } = {}) {
  const url = new URL(`${HELIX_BASE}${pathname}`);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (Array.isArray(value)) value.forEach((item) => url.searchParams.append(key, String(item)));
      else if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
  }
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${await accessToken()}`,
      'client-id': process.env.TWITCH_CLIENT_ID,
      ...(body===undefined?{}:{'content-type':'application/json'})
    },
    ...(body===undefined?{}:{body:JSON.stringify(body)}),
    signal: AbortSignal.timeout(30000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.message || payload.error || `Twitch API failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

async function currentUser() {
  const payload = await helix('/users');
  const user = payload.data?.[0];
  if (!user?.id) throw new Error('Twitch did not return the connected user');
  return user;
}

async function getVod(vodId) {
  const [payload, user] = await Promise.all([
    helix('/videos', { query: { id: String(vodId) } }), currentUser()
  ]);
  const vod = payload.data?.find((item) => String(item.id) === String(vodId));
  return requireArchivedTwitchVod(vod, vodId, user.id);
}

async function listRecentArchivedVods({ first = DEFAULT_ARCHIVED_VOD_PAGE_SIZE,
  maxPages = DEFAULT_ARCHIVED_VOD_MAX_PAGES, includeSnapshot = false } = {}) {
  const user = await currentUser();
  const requestedFirst = Math.floor(Number(first));
  const pageSize = Number.isFinite(requestedFirst) && requestedFirst > 0
    ? Math.min(100, Math.max(1, requestedFirst)) : DEFAULT_ARCHIVED_VOD_PAGE_SIZE;
  const requestedPages = Math.floor(Number(maxPages));
  const pageLimit = Number.isFinite(requestedPages) && requestedPages > 0
    ? Math.min(MAX_ARCHIVED_VOD_PAGES, Math.max(1, requestedPages))
    : DEFAULT_ARCHIVED_VOD_MAX_PAGES;
  const [firstVideosPayload, streamsPayload] = await Promise.all([
    helix('/videos', { query: { user_id: user.id, type: 'archive', first: pageSize } }),
    helix('/streams', { query: { user_id: user.id, first: 100 } })
  ]);
  const videos = [];
  const seenVodIds = new Set();
  const appendPage = (payload) => {
    for (const vod of payload.data || []) {
      const id = String(vod && vod.id || '');
      if (!id || seenVodIds.has(id)) continue;
      seenVodIds.add(id);
      videos.push(vod);
    }
  };
  appendPage(firstVideosPayload);

  const seenCursors = new Set();
  let cursor = firstVideosPayload.pagination && firstVideosPayload.pagination.cursor;
  for (let page = 1; page < pageLimit && cursor; page += 1) {
    if (seenCursors.has(cursor)) break;
    seenCursors.add(cursor);
    const payload = await helix('/videos', {
      query: { user_id: user.id, type: 'archive', first: pageSize, after: cursor }
    });
    appendPage(payload);
    const nextCursor = payload.pagination && payload.pagination.cursor;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    cursor = nextCursor;
  }

  const activeStreamIds = new Set((streamsPayload.data || [])
    .map((stream) => String(stream.id || '')).filter(Boolean));
  const archives = videos
    .filter((vod) => vod && vod.type === 'archive' && String(vod.user_id || '') === String(user.id))
    .filter((vod) => !activeStreamIds.has(String(vod.stream_id || '')) &&
      !activeStreamIds.has(String(vod.id || '')))
    .map((vod) => {
      try { return requireArchivedTwitchVod(vod, vod.id, user.id); }
      catch { return null; }
    })
    .filter(Boolean);
  return includeSnapshot ? {ownerId:String(user.id),videos:archives} : archives;
}

async function getLiveBroadcast() {
  const user = await currentUser();
  const [streamsPayload, videosPayload] = await Promise.all([
    helix('/streams', { query: { user_id: user.id, first: 1 } }),
    helix('/videos', { query: { user_id: user.id, type: 'archive', first: 20 } })
  ]);
  const stream = (streamsPayload.data || []).find((item) =>
    item && String(item.user_id || '') === String(user.id));
  if (!stream) return null;
  const vod = (videosPayload.data || []).find((item) =>
    item && item.type === 'archive' &&
    String(item.user_id || '') === String(user.id) &&
    String(item.stream_id || '') === String(stream.id || ''));
  return { user, stream, vod: vod || null };
}

async function listRecentLiveClips({ startedAt, endedAt = new Date().toISOString(), maxPages = 10 } = {}) {
  const user = await currentUser();
  const now = Date.now();
  const parsedStart = Date.parse(startedAt || '');
  const parsedEnd = Date.parse(endedAt || '');
  const start = Math.max(Number.isFinite(parsedStart) ? parsedStart : now - 60 * 60 * 1000,
    now - 7 * 24 * 60 * 60 * 1000);
  const end = Math.min(Number.isFinite(parsedEnd) ? parsedEnd : now, now);
  if (start >= end) return [];
  const pageLimitValue = Math.floor(Number(maxPages));
  const pageLimit = Number.isFinite(pageLimitValue) && pageLimitValue > 0
    ? Math.min(10, pageLimitValue) : 10;
  const clips = [];
  const seenCursors = new Set();
  let after;
  for (let page = 0; page < pageLimit; page += 1) {
    const payload = await helix('/clips', {
      query: {
        broadcaster_id: user.id,
        started_at: new Date(start).toISOString(),
        ended_at: new Date(end).toISOString(),
        first: 100,
        after
      }
    });
    clips.push(...(payload.data || []).filter((clip) =>
      String(clip.broadcaster_id || '') === String(user.id)));
    const cursor = payload.pagination && payload.pagination.cursor;
    if (!cursor || seenCursors.has(cursor)) break;
    seenCursors.add(cursor);
    after = cursor;
  }
  const unique = new Map();
  for (const clip of clips) if (clip && clip.id) unique.set(String(clip.id), clip);
  return [...unique.values()];
}

async function listClipsForVod(vod, { maxPages = 10 } = {}) {
  const user = await currentUser();
  const archive = requireArchivedTwitchVod(vod, vod && vod.id, user.id);
  const now = Date.now();
  const createdAt = Date.parse(archive.created_at || '');
  const week = 7 * 24 * 60 * 60 * 1000;
  // Search the archived broadcast's own historical window, not only recent clips.
  // Keep the window bounded and fail closed on invalid timestamps.
  if (!Number.isFinite(createdAt) || createdAt >= now) return [];
  const startedAt = createdAt;
  const endedAt = Math.min(now, startedAt + week);
  const pageLimitValue = Math.floor(Number(maxPages));
  const pageLimit = Number.isFinite(pageLimitValue) && pageLimitValue > 0
    ? Math.min(10, pageLimitValue) : 10;
  const clips = [], matchedIds=new Set();
  let pages=0, returned=0, missingArchiveId=0, foreignArchive=0, duplicates=0;
  const seenCursors = new Set();
  let after;
  for (let page = 0; page < pageLimit; page += 1) {
    const payload = await helix('/clips', {
      query: {
        broadcaster_id: user.id,
        started_at: new Date(startedAt).toISOString(),
        ended_at: new Date(endedAt).toISOString(),
        first: 100,
        after
      }
    });
    pages++;
    for(const clip of payload.data||[]){
      returned++;
      if(!clip?.video_id){missingArchiveId++;continue;}
      if(String(clip.video_id)!==String(archive.id)){foreignArchive++;continue;}
      if(!/^[A-Za-z0-9_-]{1,100}$/.test(clip.id||'')||String(clip.broadcaster_id||'')!==String(user.id))continue;
      if(matchedIds.has(clip.id)){duplicates++;continue;}
      matchedIds.add(clip.id);clips.push(clip);
    }
    const cursor = payload.pagination && payload.pagination.cursor;
    if (!cursor || seenCursors.has(cursor)) break;
    seenCursors.add(cursor);
    after = cursor;
  }
  console.info(JSON.stringify({event:'amaana_archive_clip_lookup',pages,returned,missingArchiveId,foreignArchive,duplicates,matched:clips.length}));
  return clips;
}

async function getClip(clipId) {
  const payload = await helix('/clips', { query: { id: String(clipId) } });
  const clip = payload.data?.find((item) => String(item.id) === String(clipId));
  if (!clip) {
    const error = new Error('Twitch clip timestamp metadata is not available yet');
    error.status = 425;
    throw error;
  }
  return clip;
}

async function isConnected() {
  if (!isConfigured()) return false;
  const tokens = await store.getTwitchTokens();
  return Boolean(tokens?.access_token && (tokens?.refresh_token || tokens?.expires_at > Date.now()));
}

async function connectionStatus() {
  const configured = isConfigured();
  const connected = configured && await isConnected();
  if (!connected) return { configured, connected: false };
  try {
    const user = await currentUser();
    const tokens=await store.getTwitchTokens();
    return { configured, connected: true, login: user.login, displayName: user.display_name,ownerId:String(user.id),broadcastManagementAuthorized:Array.isArray(tokens?.scope)&&tokens.scope.includes(BROADCAST_SCOPE),vodMetadataWriteSupported:false };
  } catch (error) {
    return { configured, connected: false, error: error.message };
  }
}

// Read-only capability evidence, never log credentials, user IDs or metadata.
async function probeMetadataCapabilities(expectedOwnerId) {
  const result={tokenValidated:false,ownerVerified:false,clipManagement:false,broadcastManagement:false,channelMetadataReadable:false,vodMetadataWriteSupported:false};
  try {
    if(!expectedOwnerId || !/^\d+$/.test(String(expectedOwnerId)))return {...result,state:'owner_unverified'};
    if(!await isConnected())return {...result,state:'disconnected'};
    const validation=await validateToken(await accessToken());
    result.tokenValidated=true;
    if(String(validation.user_id||'')!==String(expectedOwnerId))return {...result,state:'owner_mismatch'};
    result.ownerVerified=true;
    const scopes=Array.isArray(validation.scopes)?validation.scopes:[];
    result.clipManagement=scopes.includes('channel:manage:clips');
    result.broadcastManagement=scopes.includes(BROADCAST_SCOPE);
    const payload=await helix('/channels',{query:{broadcaster_id:String(expectedOwnerId)}});
    const channel=payload.data?.find(row=>String(row.broadcaster_id||'')===String(expectedOwnerId));
    result.channelMetadataReadable=Boolean(channel && typeof channel.title==='string' && Array.isArray(channel.tags));
    return {...result,state:!result.channelMetadataReadable?'channel_read_unverified':result.broadcastManagement?'broadcast_scope_verified':'broadcast_scope_missing'};
  }catch(error){
    const httpStatus=Number(error.status);
    return {...result,state:'probe_failed',httpStatus:Number.isInteger(httpStatus)&&httpStatus>=400&&httpStatus<=599?httpStatus:null};
  }
}

async function ownedStreamMetadata(ownerId) {
  const validation=await validateToken(await accessToken());
  if(!/^\d+$/.test(String(ownerId||''))||String(validation.user_id)!==String(ownerId)||!validation.scopes?.includes(BROADCAST_SCOPE))throw Object.assign(Error('Twitch metadata permission or owner mismatch'),{status:403});
  const [channels,streams]=await Promise.all([helix('/channels',{query:{broadcaster_id:ownerId}}),helix('/streams',{query:{user_id:ownerId,first:1}})]);
  const channel=channels.data?.find(v=>String(v.broadcaster_id)===String(ownerId));
  if(!channel)throw Error('Owned channel metadata unavailable');
  const stream=streams.data?.find(v=>String(v.user_id)===String(ownerId)&&v.type==='live');
  return {channel,stream:stream||null};
}
async function updateOwnedStreamMetadata(ownerId,patch) {
  const validation=await validateToken(await accessToken());
  if(!/^\d+$/.test(String(ownerId||''))||String(validation.user_id)!==String(ownerId)||!validation.scopes?.includes(BROADCAST_SCOPE))throw Object.assign(Error('Twitch metadata permission or owner mismatch'),{status:403});
  if(!patch||!Object.keys(patch).length||Object.keys(patch).some(k=>!['title','tags'].includes(k)))throw Error('Unsupported metadata patch');
  if('title' in patch&&(typeof patch.title!=='string'||!patch.title.trim()||Array.from(patch.title).length>140))throw Error('Invalid title');
  if('tags' in patch&&(!Array.isArray(patch.tags)||!patch.tags.length||patch.tags.length>10||patch.tags.some(t=>typeof t!=='string'||!/^\p{L}[\p{L}\p{N}]{0,24}$/u.test(t))))throw Error('Invalid tags');
  await helix('/channels',{method:'PATCH',query:{broadcaster_id:ownerId},body:patch});
}

async function createClipFromVod({ vodId, vodOffset, duration, title }) {
  const user = await currentUser();
  const payload = await helix('/videos/clips', {
    method: 'POST',
    query: {
      editor_id: user.id,
      broadcaster_id: user.id,
      vod_id: vodId,
      vod_offset: Math.round(vodOffset),
      duration: Number(duration.toFixed(1)),
      title
    }
  });
  const clip = payload.data?.[0];
  if (!clip?.id) throw new Error('Twitch accepted the request but did not return a clip ID');
  return { ...clip, broadcasterId: user.id, editorId: user.id };
}

async function waitForClipDownload({ clipId, broadcasterId, editorId, maxAttempts = 31,
  pollIntervalMs = 2000 }) {
  let lastError;
  const attemptsValue = Math.floor(Number(maxAttempts));
  const attempts = Number.isFinite(attemptsValue) ? Math.max(1, Math.min(40, attemptsValue)) : 31;
  const intervalValue = Math.floor(Number(pollIntervalMs));
  const interval = Number.isFinite(intervalValue) ? Math.max(250, Math.min(5000, intervalValue)) : 2000;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, interval));
    try {
      const payload = await helix('/clips/downloads', {
        query: { broadcaster_id: broadcasterId, editor_id: editorId, clip_id: clipId }
      });
      const item = payload.data?.[0];
      if (item?.portrait_download_url || item?.landscape_download_url) return item;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('Twitch clip media was not ready in time');
}

function validateDownloadUrl(value) {
  const url = new URL(value);
  const allowed = url.protocol === 'https:' && (
    url.hostname === 'twitchcdn.net' ||
    url.hostname.endsWith('.twitchcdn.net') ||
    url.hostname === 'ttvnw.net' ||
    url.hostname.endsWith('.ttvnw.net') ||
    TRUSTED_CLIP_DOWNLOAD_HOSTS.has(url.hostname)
  );
  if (!allowed) {
    const error = new Error('Twitch returned an unexpected clip download host: ' + url.hostname);
    error.status = 502;
    throw error;
  }
  return url;
}

async function downloadClip(urlValue, destination, {maxBytes=500*1024*1024} = {}) {
  if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>500*1024*1024) throw new Error('Invalid clip download limit');
  let url = validateDownloadUrl(urlValue);
  let response;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(120000) });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get('location');
    if (!location) throw new Error('Twitch clip download redirect was missing a destination');
    url = validateDownloadUrl(new URL(location, url).toString());
  }
  if (!response.ok || !response.body) throw new Error(`Twitch clip download failed (${response.status})`);
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > maxBytes) throw new Error('Twitch clip is unexpectedly large');
  let received=0;
  const limiter=new (require('stream').Transform)({transform(chunk,encoding,callback){received+=chunk.length;callback(received>maxBytes?new Error('Twitch clip exceeds download limit'):null,chunk);}});
  await pipeline(Readable.fromWeb(response.body),limiter,fs.createWriteStream(destination,{flags:'wx'}));
}

module.exports = {
  isConfigured,
  isConnected,
  connectionStatus,
  probeMetadataCapabilities,
  ownedStreamMetadata,
  updateOwnedStreamMetadata,
  authorizationUrl,
  exchangeCode,
  createClipFromVod,
  getVod,
  listRecentArchivedVods,
  getLiveBroadcast,
  listRecentLiveClips,
  listClipsForVod,
  getClip,
  waitForClipDownload,
  downloadClip
};

