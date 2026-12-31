require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const multer = require('multer');
const store = require('./store');
const youtube = require('./youtube');
const {scopedYouTubeClient}=require('./youtube-quota');
const botYoutube=bot=>scopedYouTubeClient(youtube,bot);
const { google } = require('googleapis');
const shortsChannel = scopedYouTubeClient(require('./shorts-channel').createShortsChannel({
  store, clientFactory:()=>new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID,process.env.GOOGLE_CLIENT_SECRET,new URL('/oauth2/callback',process.env.BASE_URL).toString()),
  serviceFactory:client=>require('./youtube-quota').instrumentYouTubeDataApi(google.youtube({version:'v3',auth:client}),store,{priority:true})
}), 'shorts_channel');
const twitch = require('./twitch');
const { createTwitchVodDiscovery } = require('./twitch-vod-discovery');
const { createStreamMetadataAutopilot } = require('./twitch-stream-metadata');
const video = require('./video');
const tiktok = require('./tiktok');
const { createShortViewMonitor, TIKTOK_VIEW_THRESHOLD } = require('./short-views');
const { createSeoWorker } = require('./seo-worker');
const { createOfflineYoutubeWorker } = require('./offline-youtube-worker');
const { createChannelTagWorker } = require('./channel-tag-worker');
const { createMonetizationWorker } = require('./monetization-worker');
const { createSeoMarket, detectGame } = require('./seo-market');
const { createVidIQMarket } = require('./vidiq-market');
const { normalizeContext } = require('./seo-package');
const { normalizeJapaneseChannelLocalization, suggestJapaneseChannelLocalization } = require('./channel-localization');
const { createJapaneseLocalizationWorker } = require('./japanese-localization-worker');
const { hasVerifiedGameplayHighlight, hasVerifiedLiveGameplayClip } = require('./highlight-validation');
const { buildHighlightTimeline, buildHighlightDescription } = require('./highlight-metadata');
const { createBatchQueue, createHighlightProcessor, findDueHighlightRetries,
  shouldRequeueStaleYoutubeUploadIntent,
  shouldPullForwardTwitchMetadataRetry, shouldRequeueUnexpectedTwitchDownloadHost,
  shouldPullForwardAllowedTwitchDownloadHost, shouldRequeueTwitchSegmentDurationFailure } = require('./highlight-pipeline');
const { createTwitchHighlightDiscovery, DEFAULT_LIVE_SCAN_INTERVAL_MS,
  DEFAULT_LIVE_CAPTURE_INTERVAL_MS } = require('./twitch-highlight-discovery');
const { resumableTwitchClipDrafts, resumableHighlightBatchDrafts, singleClipUploadUncertain } = require('./highlight-job-recovery');
const { getYouTubeDataApiQuotaBlock, callYouTubeDataApi } = require('./youtube-quota');
const { clipRetryDelayMs, isRetryableCommunityClipError, isVerifiedGameplayResult, reuseOrVerifyGameplay } = require('./twitch-community-clips');
const { publishApprovedDraft } = require('./draft-publication');
const { auditVideo, channelSuggestions, problem, assertVideoMatchesCatalog } = require('./seo-publish');
const { createSessionStore } = require('./session-store');
const { createAdminLoginProtection } = require('./admin-login-protection');
const { normalizeHttpError } = require('./http-error-response');
const { canAddVideoToPlaylist } = require('./youtube-playlists');
const { parseGoogleSearchConsoleCsv } = require('./google-search-console');
const { createPlaylistAutoAssigner } = require('./playlist-auto');
const { analyzeGameplayFrames } = require('./video-analysis');
const { gameplayEventLabel } = require('./gameplay-vision');
const { planScreenCaptureShort, MAX_CAPTURE_SEGMENTS } = require('./live-screen-capture');
const { createNativeClips } = require('./native-clips-shadow');
const { createNativeBatchShort } = require('./native-batch-short');

for (const name of ['BASE_URL', 'DATABASE_URL', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'SESSION_SECRET', 'TOKEN_ENCRYPTION_KEY', 'AGENT_KEY', 'ADMIN_KEY']) {
  if (!process.env[name]) throw new Error(`Missing required environment variable: ${name}`);
}

const app = express();
const adminLoginProtection = createAdminLoginProtection();
const uploadDir = path.resolve(process.env.UPLOAD_DIR || './uploads');
const publicDir = path.resolve(__dirname, '../public');
fs.mkdirSync(uploadDir, { recursive: true });
const nativeClips = createNativeClips({ root: uploadDir, video, binary: require('ffmpeg-static'), verifyExisting: isVerifiedGameplayResult });
const approvedPreviewJob=require('./owner-approved-preview').createApprovedPreviewJob({store,twitch,youtube:botYoutube('owner_preview'),video,binary:require('ffmpeg-static'),root:uploadDir});
const ownerEditReview=require('./owner-edit-review').createEditReview({store,twitch,video,binary:require('ffmpeg-static'),root:uploadDir});
const evidencePreview=require('./evidence-selected-preview').createEvidencePreview({store,twitch,video,binary:require('ffmpeg-static'),root:uploadDir});
const approvedEvidencePublication=require('./approved-evidence-publication').createApprovedEvidencePublication({store,twitch,youtube:botYoutube('approved_publication'),preview:evidencePreview});

const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 2 * 1024 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype.startsWith('video/'))
});
const googleSearchCsvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 }
});
const liveCaptureUpload = multer({
  dest: uploadDir,
  limits: { fileSize: 40 * 1024 * 1024, files: MAX_CAPTURE_SEGMENTS },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype.startsWith('video/'))
});
const usedLiveCaptureProofs = new Map();
const lastLiveScreenAnalysisBySession = new Map();
const LIVE_SCREEN_MIN_ANALYSIS_INTERVAL_MS = 20 * 1000;

function uploadGoogleSearchCsv(req, res, next) {
  googleSearchCsvUpload.single('file')(req, res, (error) => {
    if (!error) return next();
    return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
      .json({ error: error.code === 'LIMIT_FILE_SIZE'
        ? 'CSV upload must be 5 MB or smaller'
        : 'Upload one Search Console CSV file' });
  });
}

function isIsoDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
  const parsed = new Date(String(value) + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

// Aggregate only; no request URLs, IPs, headers, identities or bodies.
const collectiveHttp={completed:0,serverErrors:0,clientErrors:0,totalMs:0,maxMs:0};
let collectiveSessionPolicy=null,collectiveRibbonReceipt=null,collectivePublicAudit=null;
app.set('trust proxy', 1);
app.use(helmet());
app.use((_req,res,next)=>{
  const began=process.hrtime.bigint();
  res.once('finish',()=>{
    const elapsed=Number(process.hrtime.bigint()-began)/1e6;
    if(!Number.isFinite(elapsed)||collectiveHttp.completed>=1000000000)return;
    collectiveHttp.completed++;collectiveHttp.totalMs+=elapsed;
    collectiveHttp.maxMs=Math.max(collectiveHttp.maxMs,elapsed);
    if(res.statusCode>=500)collectiveHttp.serverErrors++;
    else if(res.statusCode>=400)collectiveHttp.clientErrors++;
  });
  next();
});
async function auditCollectivePublicRoot(){
  const pending=[publicDir];let checked=0,riskyNames=0,symlinks=0;
  try{
    while(pending.length){
      const dir=pending.pop();
      for(const entry of await fs.promises.readdir(dir,{withFileTypes:true})){
        if(++checked>5000)return {state:'bounded_limit',checked:5000,repositoryVisibilityVerified:false};
        if(/^(?:\.env(?:\.|$)|\.git$|\.npmrc$|credentials(?:\.|$)|secrets?(?:\.|$)|.*\.(?:pem|key|p12|sqlite|sql|bak)$)/i.test(entry.name))riskyNames++;
        if(entry.isSymbolicLink()){symlinks++;continue;}
        if(entry.isDirectory())pending.push(path.join(dir,entry.name));
      }
    }
    return {state:'observed',checked,riskyNames,symlinks,repositoryVisibilityVerified:false};
  }catch{return {state:'read_errors',repositoryVisibilityVerified:false};}
}
function collectiveRuntimeEvidence(){
  const h=collectiveHttp;
  return {http:{completed:h.completed,serverErrors:h.serverErrors,clientErrors:h.clientErrors,
    meanMs:h.completed?Math.round(h.totalMs/h.completed*10)/10:null,maxMs:h.completed?Math.round(h.maxMs*10)/10:null},
    session:collectiveSessionPolicy,ribbon:collectiveRibbonReceipt,publicAudit:collectivePublicAudit,
    vision:video.gameplayVisionStatus(),helmetInstalled:true,trustProxy:app.get('trust proxy')===1};
}
app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  res.set('X-Request-Id', req.requestId);
  next();
});
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));
let sessionMiddleware;
app.use((req, res, next) => sessionMiddleware(req, res, next));
app.use(express.static(publicDir, {
  index: false,
  maxAge: '1h',
  setHeaders(res, filePath) {
    if (['.js', '.css'].includes(path.extname(filePath))) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
  }
}));

function keysMatch(supplied, expected) {
  const a = Buffer.from(String(supplied || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function keyGuard(environmentName, message) {
  return (req, res, next) => {
    const supplied = req.get(environmentName === 'ADMIN_KEY' ? 'x-admin-key' : 'x-agent-key');
    if (!keysMatch(supplied, process.env[environmentName])) return res.status(401).json({ error: message });
    next();
  };
}

const agentKey = keyGuard('AGENT_KEY', 'Agent key required');
const clipQueue = [];
const queuedClipIds = new Set();
let clipWorkerRunning = false;
const tiktokJobs = new Set();
const market = createSeoMarket({ store, youtube:botYoutube('market') });
const vidiqMarket = createVidIQMarket({ store });
const playlistAuto = createPlaylistAutoAssigner({ store, youtube:botYoutube('grove') });
const channelTagWorker = createChannelTagWorker({ store, youtube:botYoutube('creator_tags') });
setInterval(() => channelTagWorker.schedule(), 5 * 60 * 1000).unref?.();
const japaneseLocalizationWorker = createJapaneseLocalizationWorker({ store, youtube:botYoutube('sakura'), targetChannelId: 'UC8C-RJ78JgAYHcNzptz2r7w', verifySaved: true });
japaneseLocalizationWorker.getState().then((state) => {
  if (state.enabled) japaneseLocalizationWorker.schedule(true);
}).catch((error) => console.error('Japanese localization autopilot startup check failed:', error.message));
const seo = createSeoWorker({ store, youtube:botYoutube('seo'), market, vidiqMarket, playlistAuto });
const monetization = createMonetizationWorker({ store, youtube:botYoutube('monetization') });
const twitchVodDiscovery = createTwitchVodDiscovery({ store, twitch });
const streamMetadataAutopilot=createStreamMetadataAutopilot({store,twitch});
const optimizeTwitchStream=()=>streamMetadataAutopilot.run().catch(()=>console.warn('Twitch stream metadata worker unavailable'));
setInterval(optimizeTwitchStream,5*60*1000).unref();
const probeTwitchMetadata = async () => {
  const inventory=await store.getTwitchVodDiscoveryState();
  const result=await twitch.probeMetadataCapabilities(inventory?.ownerId);
  console.info('Twitch metadata capability probe: '+JSON.stringify(result));
  return result;
};
const scanTwitchVods = () => twitchVodDiscovery.run().catch(() => console.warn('Twitch VOD discovery unavailable; retry on next scheduled scan'));
setInterval(scanTwitchVods, 5 * 60 * 1000).unref();
const configuredHighlightAttempts = Number(process.env.HIGHLIGHT_MAX_AUTO_ATTEMPTS);
const highlightMaxAutoAttempts = Number.isSafeInteger(configuredHighlightAttempts) && configuredHighlightAttempts > 0
  ? Math.min(configuredHighlightAttempts, 24) : 12;

async function autoAssignPlaylist(metadata) {
  try {
    return await playlistAuto.assign(metadata);
  } catch (error) {
    console.error('Automatic playlist assignment failed:', error.message);
    return { state: 'retry', reason: String(error.message || 'YouTube request failed').slice(0, 300) };
  }
}

async function autoAssignPublishedPlaylist(videoId, draft) {
  try {
    const video = await youtube.getVideo(videoId);
    if (!video?.snippet) return { state: 'retry', reason: 'Published video metadata is not available yet' };
    return await autoAssignPlaylist({
      id: videoId,
      privacyStatus: video.status?.privacyStatus,
      title: video.snippet.title || draft.title,
      description: video.snippet.description || '',
      tags: video.snippet.tags || [],
      context: draft.context || {}
    });
  } catch (error) {
    console.error('Published video playlist classification failed:', error.message);
    return { state: 'retry', reason: String(error.message || 'Video metadata unavailable').slice(0, 300) };
  }
}
const SHORT_VIEW_CHECK_INTERVAL_MS = 60 * 60 * 1000;
let lastShortViewCheck = 0;
let shortViewCheckRunning = false;

async function queueTikTokShort(draft, automatic = false) {
  if (!draft?.tiktokEligible || draft.youtubePrivacyStatus !== 'public' ||
      !Number.isSafeInteger(draft.youtubeViews) || draft.youtubeViews <= TIKTOK_VIEW_THRESHOLD) {
    return false;
  }
  if (draft.tiktokPublishId && draft.tiktokStatus !== 'failed') return false;
  if (tiktokJobs.has(draft.id) || draft.tiktokStatus === 'preparing' &&
      Date.now() - Date.parse(draft.tiktokQueuedAt || 0) < 15 * 60 * 1000) return false;
  if (automatic && (!draft.tiktokAutoSendConsent || draft.tiktokAttemptedAt || tiktokJobs.size)) return false;
  const connection = await tiktok.connectionStatus();
  if (!connection.connected) return false;
  if (automatic) {
    const recent = (await store.listDrafts()).filter((item) => item.tiktokAttemptedAt &&
      Date.now() - Date.parse(item.tiktokAttemptedAt) < 24 * 60 * 60 * 1000);
    if (recent.length >= 5 || recent.some((item) =>
      Date.now() - Date.parse(item.tiktokAttemptedAt) < 55 * 60 * 1000)) return false;
  }
  // The connection check above yields to other requests. Check the local lock again.
  if (tiktokJobs.has(draft.id) || automatic && tiktokJobs.size) return false;
  tiktokJobs.add(draft.id);
  try {
    const claimed = await store.claimTikTokDelivery(draft.id, automatic);
    if (!claimed) { tiktokJobs.delete(draft.id); return false; }
  } catch (error) { tiktokJobs.delete(draft.id); throw error; }
  setImmediate(() => sendTikTokShort(draft.id));
  return true;
}

const shortViews = createShortViewMonitor({ store, youtube:botYoutube('short_views'), onEligible: async (draft) => {
  try { await queueTikTokShort(draft, true); }
  catch (error) { console.error(`TikTok auto delivery ${draft.id} failed:`, error.message); }
} });

function scheduleShortViewCheck() {
  if (shortViewCheckRunning || Date.now() - lastShortViewCheck < SHORT_VIEW_CHECK_INTERVAL_MS) return;
  lastShortViewCheck = Date.now();
  shortViewCheckRunning = true;
  setImmediate(async () => {
    try { await shortViews.refreshAll(); }
    catch (error) { console.error('YouTube Short view check failed:', error.message); }
    finally { shortViewCheckRunning = false; }
  });
}

function tiktokMediaPath(id) {
  return path.join(uploadDir, `tiktok-${id}.mp4`);
}

function tiktokMediaSignature(id, expires) {
  return crypto.createHmac('sha256', process.env.TOKEN_ENCRYPTION_KEY)
    .update(`${id}:${expires}`).digest('hex');
}

async function generateTikTokShort(draft) {
  const parent = await store.getDraft(draft.parentId);
  const clip = parent?.twitchClips?.[draft.highlightIndex];
  if (parent?.sourceType !== 'twitch_highlight_batch' || !clip?.id) {
    throw new Error('Source Twitch clip is unavailable for this Short');
  }
  const directory = path.join(uploadDir, `tiktok-work-${draft.id}`);
  const output = tiktokMediaPath(draft.id);
  await fs.promises.mkdir(directory, { recursive: true });
  try {
    const download = await twitch.waitForClipDownload({
      clipId: clip.id, broadcasterId: clip.broadcasterId, editorId: clip.editorId
    });
    const url = download.landscape_download_url;
    if (!url) throw new Error('Twitch clip has no landscape gameplay source; portrait-only Twitch media is rejected');
    const source = path.join(directory, 'source.mp4');
    const highlight = path.join(directory, 'highlight.mp4');
    const short = path.join(directory, 'short.mp4');
    await twitch.downloadClip(url, source);
    const durations = await video.assembleHighlights([source], highlight, directory);
    await video.shortFromHighlight(highlight, 0, Math.min(60, durations[0]), short);
    await fs.promises.rename(short, output);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
  return output;
}

async function sendTikTokShort(id) {
  let initiatedPublishId;
  try {
    const draft = await store.getDraft(id);
    if (!draft || draft.sourceType !== 'twitch_highlight_short') return;
    await generateTikTokShort(draft);
    const expires = Math.floor(Date.now() / 1000) + 2 * 60 * 60;
    const signature = tiktokMediaSignature(id, expires);
    const url = new URL(`/tiktok-media/${id}/${expires}/${signature}.mp4`, process.env.BASE_URL);
    if (url.protocol !== 'https:') throw new Error('TikTok requires an HTTPS media URL');
    const checked = await shortViews.refreshOne(id);
    if (!checked?.tiktokEligible) throw new Error('YouTube Short is no longer public with over 2,000 views');
    initiatedPublishId = await tiktok.uploadToInbox(url.toString());
    await store.updateDraft(id, { tiktokStatus: 'processing_download', tiktokPublishId: initiatedPublishId,
      tiktokError: null, tiktokSentAt: new Date().toISOString() });
  } catch (error) {
    console.error(`TikTok inbox job ${id} failed:`, error.message);
    if (initiatedPublishId) {
      // TikTok may already be downloading. Keep the file available if database persistence fails.
      await store.updateDraft(id, { tiktokStatus: 'processing_download', tiktokPublishId: initiatedPublishId,
        tiktokError: cleanText(error.message, 300) }).catch(() => {});
    } else {
      unlinkQuietly(tiktokMediaPath(id));
      await store.updateDraft(id, { tiktokStatus: 'failed', tiktokError: cleanText(error.message, 300) }).catch(() => {});
    }
  } finally {
    if (initiatedPublishId) {
      const timer = setTimeout(() => unlinkQuietly(tiktokMediaPath(id)), 2 * 60 * 60 * 1000);
      timer.unref();
    }
    tiktokJobs.delete(id);
  }
}

function admin(req, res, next) {
  if (req.session?.adminAuthenticated || keysMatch(req.get('x-admin-key'), process.env.ADMIN_KEY)) return next();
  return res.status(401).json({ error: 'Owner approval required' });
}

function agentOrAdmin(req, res, next) {
  if (req.session?.adminAuthenticated || keysMatch(req.get('x-admin-key'), process.env.ADMIN_KEY)) return next();
  return agentKey(req, res, next);
}

function cleanText(value, maxLength) {
  return String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function signLiveCaptureProof(marker, assessment, now = Date.now()) {
  const payload = {
    nonce: crypto.randomUUID(),
    issuedAt: now,
    eventType: cleanText(marker.eventType, 30),
    offsetSeconds: Number(marker.offsetSeconds),
    confidence: Number(marker.confidence),
    evidence: cleanText(marker.evidence, 180),
    gameName: cleanText(assessment.gameName, 100),
    provider: cleanText(assessment.provider, 40),
    model: cleanText(assessment.model, 80)
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${signature}`;
}

function verifyLiveCaptureProof(token, now = Date.now()) {
  const [body, signature, extra] = String(token || '').split('.');
  if (!body || !signature || extra || body.length > 3000 || signature.length > 100) {
    throw Object.assign(new Error('A recent server-verified gameplay marker is required'), { status: 400 });
  }
  const expected = crypto.createHmac('sha256', process.env.SESSION_SECRET).update(body).digest();
  let supplied;
  try { supplied = Buffer.from(signature, 'base64url'); }
  catch { supplied = Buffer.alloc(0); }
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    throw Object.assign(new Error('Gameplay marker verification expired; analyze the live window again'), { status: 403 });
  }
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); }
  catch { throw Object.assign(new Error('Gameplay marker verification is malformed'), { status: 400 }); }
  if (!payload || !/^[0-9a-f-]{36}$/i.test(payload.nonce || '') ||
      !Number.isFinite(payload.issuedAt) || now - payload.issuedAt > 10 * 60 * 1000 ||
      payload.issuedAt > now + 30 * 1000 || !['fight', 'rare_loot', 'clutch'].includes(payload.eventType) ||
      !Number.isFinite(payload.offsetSeconds) || payload.offsetSeconds < 0 ||
      !Number.isFinite(payload.confidence) || payload.confidence < 0.8 || payload.confidence > 1 ||
      !payload.evidence || !payload.provider || !payload.model) {
    throw Object.assign(new Error('Gameplay marker verification is invalid or expired'), { status: 403 });
  }
  const previous = usedLiveCaptureProofs.get(payload.nonce);
  if (previous) throw Object.assign(new Error('This gameplay marker has already been used'), { status: 409 });
  for (const [nonce, usedAt] of usedLiveCaptureProofs) {
    if (now - usedAt > 10 * 60 * 1000) usedLiveCaptureProofs.delete(nonce);
  }
  return payload;
}

function unlinkQuietly(filePath) {
  if (filePath) fs.unlink(filePath, () => {});
}

async function processTwitchClipDraft(id) {
  let sourcePath;
  let shortPath;
  try {
    let draft = await store.getDraft(id);
    if (!draft || draft.sourceType !== 'twitch_vod' || draft.status === 'awaiting_owner_approval' ||
        draft.status === 'excluded_by_owner') return;
    if (draft.youtubeVideoId || singleClipUploadUncertain(draft)) return;
    const quotaBlock = await getYouTubeDataApiQuotaBlock(store);
    if (quotaBlock) {
      await store.updateDraft(id,{status:'clip_retry_wait',productionState:'retry_scheduled',
        nextClipAttemptAt:new Date(quotaBlock.blockedUntil+60000).toISOString(),error:'YouTube quota pause before clip processing'});
      return;
    }
    if (draft.discoverySource === 'twitch_community_clip') {
      draft = await store.updateDraft(id, {
        clipAttemptCount: (Number(draft.clipAttemptCount) || 0) + 1,
        lastClipAttemptAt: new Date().toISOString()
      });
    }
    if (['twitch_live_capture', 'twitch_auto_marker'].includes(draft.discoverySource) &&
        !hasVerifiedLiveGameplayClip(draft)) {
      throw new Error('Live Twitch clip did not pass gameplay verification; no YouTube upload was made');
    }
    if (!await twitch.isConnected()) throw new Error('Connect Twitch in Amaana before processing VOD highlights');

    if (!draft.twitchClipId) {
      draft = await store.updateDraft(id, { status: 'creating_twitch_clip', error: null });
      const clip = await twitch.createClipFromVod({
        vodId: draft.vodId,
        vodOffset: draft.endSeconds,
        duration: draft.duration,
        title: draft.title
      });
      draft = await store.updateDraft(id, {
        status: 'waiting_for_clip_media',
        twitchClipId: clip.id,
        twitchEditUrl: clip.edit_url,
        twitchUrl: `https://clips.twitch.tv/${clip.id}`,
        twitchBroadcasterId: clip.broadcasterId,
        twitchEditorId: clip.editorId
      });
    }

    const download = await twitch.waitForClipDownload({
      clipId: draft.twitchClipId,
      broadcasterId: draft.twitchBroadcasterId,
      editorId: draft.twitchEditorId
    });
    const landscapeUrl = download.landscape_download_url;
    if (!landscapeUrl) throw new Error('Twitch clip has no landscape gameplay source; portrait-only Twitch media is rejected');

    sourcePath = path.join(uploadDir, `${id}-source.mp4`);
    shortPath = path.join(uploadDir, `${id}-short.mp4`);
    await Promise.all([
      fs.promises.rm(sourcePath, { force: true }),
      fs.promises.rm(shortPath, { force: true })
    ]);
    await store.updateDraft(id, { status: 'downloading_twitch_clip' });
    await twitch.downloadClip(landscapeUrl, sourcePath);
    if (draft.discoverySource === 'twitch_community_clip') {
      const reusableGameplay = isVerifiedGameplayResult(draft.visualGameplayVerification);
      if (typeof video.inspectMedia !== 'function' || (!reusableGameplay &&
          (!video.gameplayVisionStatus().enabled || typeof video.verifyGameplay !== 'function'))) {
        throw new Error('Community Twitch clip is held because visual gameplay verification is unavailable');
      }
      const media = await video.inspectMedia(sourcePath);
      const width = Number(media && media.width);
      const height = Number(media && media.height);
      const mediaDuration = Number(media && media.durationSeconds);
      if (!Number.isFinite(width) || !Number.isFinite(height) || height <= 0 || width / height < 1.6 ||
          !Number.isFinite(mediaDuration) || Math.abs(mediaDuration - Number(draft.duration)) > 2) {
        throw new Error('Community Twitch clip failed landscape media validation');
      }
      const { gameplay, reused } = await reuseOrVerifyGameplay(
        draft.visualGameplayVerification, () => video.verifyGameplay(sourcePath));
      if (!reused) {
        draft = await store.updateDraft(id, {
          visualGameplayVerification: { ...gameplay, media, verifiedAt: new Date().toISOString() }
        });
      }
    }
    // Isolated shadow output is discarded; the existing upload path is unchanged.
    await nativeClips.shadow({ draft, input: sourcePath }).catch(() => console.warn('Native Clips shadow unavailable'));
    await store.updateDraft(id, { status: 'formatting_vertical_short' });
    await video.convertLandscapeToShort(sourcePath, shortPath);
    if (typeof video.validateShort !== 'function') {
      throw new Error('Rendered Twitch Short cannot be validated; no YouTube upload was made');
    }
    await video.validateShort(shortPath, draft.duration);

    const description = require('./upload-intent-evidence').singleClipDescription(draft);
    const intentId=crypto.randomUUID();
    const uploaded = await callYouTubeDataApi(store, async () => {
      const claim=await store.claimYoutubeUpload(id,intentId,new Date().toISOString(),
        {title:draft.title,description,duration:draft.duration});
      if(!claim.claimed)return null;
      return botYoutube('clip_upload').uploadPrivate({
        filePath:shortPath,title:draft.title,description,
        tags:['@saevond','gaming','livestream highlights','Shorts'],madeForKids:false
      });
    });
    if(!uploaded)return;
    if(!uploaded.id)throw Error('YouTube upload response has no video ID; reconcile before retry');
    await store.updateDraft(id, {
      youtubeVideoId: uploaded.id,
      youtubeUploadIntentId:null,youtubeUploadIntentCreatedAt:null,
      status: 'awaiting_owner_approval',mediaValidation:'passed',
      error: null,
      processedAt: new Date().toISOString()
    });
    const playlistAssignment = await autoAssignPlaylist({
      id: uploaded.id, privacyStatus: 'private', title: draft.title, description,
      tags: ['@saevond', 'gaming', 'livestream highlights', 'Shorts'],
      context: { topic: draft.reason || draft.title, takeaways: draft.reason || draft.title, videoType: 'Gameplay' }
    });
    await store.updateDraft(id, {
      playlistAssignment,
      youtubeVideoId: uploaded.id,
      status: 'awaiting_owner_approval',
      error: null,
      processedAt: new Date().toISOString()
    });
    await seo.registerUpload(uploaded.id, {
      title: draft.title, description, tags: ['@saevond', 'gaming', 'livestream highlights', 'Shorts'],
      durationSeconds: draft.duration,
      context: { takeaways: draft.reason || draft.title, videoType: 'Gameplay' },
      markers: [{ kind: 'clip', startSeconds: 0, endSeconds: draft.duration,
        title: draft.title, provenance: 'twitch_highlight' }],
      playlistAssignment
    }).catch((error) => console.error('Short SEO registration failed:', error.message));
  } catch (error) {
    console.error(`Twitch clip job ${id} failed:`, error.message);
    const latest = await store.getDraft(id).catch(() => null);
    if (latest && latest.youtubeVideoId) {
      return;
    } else if(latest && singleClipUploadUncertain(latest)){
      // An upload may have reached YouTube. Never clear the intent or replay it.
      await store.updateDraft(id,{status:'clip_upload_uncertain',productionState:'upload_uncertain',
        nextClipAttemptAt:null,error:cleanText(error.message,500)}).catch(()=>{});
    } else if(latest && error.youtubeDataApiQuotaBlock){
      await store.updateDraft(id,{status:'clip_retry_wait',productionState:'retry_scheduled',
        nextClipAttemptAt:new Date(error.youtubeDataApiQuotaBlock.blockedUntil+60000).toISOString(),
        error:'YouTube quota pause before upload claim'}).catch(()=>{});
    } else if (latest && latest.discoverySource === 'twitch_community_clip' &&
        latest.status !== 'uploading_private_to_youtube' && Number(latest.clipAttemptCount) < 8 &&
        isRetryableCommunityClipError(error)) {
      const attempt = Math.max(1, Number(latest.clipAttemptCount) || 1);
      const requestedRetryAfter = Number(error.retryAfterMs);
      const retryDelayMs = Math.min(6 * 60 * 60 * 1000, Math.max(clipRetryDelayMs(attempt, id),
        Number.isFinite(requestedRetryAfter) && requestedRetryAfter > 0 ? requestedRetryAfter : 0));
      const nextClipAttemptAt = new Date(Date.now() + retryDelayMs).toISOString();
      await store.updateDraft(id, {
        status: 'clip_retry_wait', productionState: 'retry_scheduled', nextClipAttemptAt,
        error: cleanText(error.message, 500)
      }).catch(() => {});
    } else if (latest && latest.discoverySource === 'twitch_community_clip' &&
        latest.status === 'uploading_private_to_youtube') {
      await store.updateDraft(id, { status: 'clip_upload_uncertain', error: cleanText(error.message, 500) }).catch(() => {});
    } else {
      await store.updateDraft(id, { status: 'clip_failed', error: cleanText(error.message, 500) }).catch(() => {});
    }
  } finally {
    unlinkQuietly(sourcePath);
    unlinkQuietly(shortPath);
  }
}

async function runClipQueue() {
  if (clipWorkerRunning) return;
  clipWorkerRunning = true;
  try {
    while (clipQueue.length) {
      const id = clipQueue.shift();
      try { await processTwitchClipDraft(id); } finally { queuedClipIds.delete(id); }
    }
  } finally {
    clipWorkerRunning = false;
  }
}

function enqueueClipProcessing(id) {
  if (queuedClipIds.has(id)) return;
  queuedClipIds.add(id);
  clipQueue.push(id);
  setImmediate(() => runClipQueue().catch((error) => console.error('Clip queue failed:', error.message)));
}

const nativeBatchShort = createNativeBatchShort({ video, binary: require('ffmpeg-static'), ready: () => nativeClips.status().ready });
const processHighlightBatch = createHighlightProcessor({
  nativeBatchShort,
  uploadDir, store, twitch, video, youtube:botYoutube('highlight_batch'), seo, autoAssignPlaylist,
  buildHighlightTimeline, buildHighlightDescription, cleanText,
  maxAutoAttempts: highlightMaxAutoAttempts,
  autoPublish: process.env.HIGHLIGHT_AUTO_PUBLISH === 'true',
  // Publication is opt-in for every highlight path and stays disabled by default.
  liveAutoPublish: process.env.LIVE_HIGHLIGHT_AUTO_PUBLISH === 'true',
  canAutoPublish: () => youtube.canApprove(),
  logError: (id, error) => console.error('Highlight batch ' + id + ' failed:', error.message),
  logHeld: (id, reason) => console.warn(JSON.stringify({
    event: 'highlight_autopublish_held', batchId: id, reason
  })),
  logSuccess: (id, shorts) => console.info(JSON.stringify({
    event: 'highlight_batch_ready_for_owner_review', batchId: id, shortCount: shorts
  })),
  logPublished: (id, shorts) => console.info(JSON.stringify({
    event: 'highlight_batch_published', batchId: id, shortCount: shorts, outputCount: shorts + 1
  }))
});const highlightBatchQueue = createBatchQueue(processHighlightBatch, {
  onError: (id, error) => console.error('Highlight batch queue failed for ' + id + ':', error.message)
});
function enqueueHighlightBatch(id) {
  return highlightBatchQueue.enqueue(id);
}
const twitchHighlightDiscovery = createTwitchHighlightDiscovery({
  twitch, store, video, enqueueBatch: enqueueHighlightBatch, enqueueClip: enqueueClipProcessing,
  liveAgentMode: process.env.LIVE_HIGHLIGHT_AGENTS !== 'false',
  visualGameplayVerificationAvailable: () => video.gameplayVisionStatus().enabled
});
const offlineYoutubeWorker = createOfflineYoutubeWorker({ store, youtube:botYoutube('offline'), seo, monetization, channelTags: channelTagWorker, liveStatus: () => twitchHighlightDiscovery.status() });
const bottleneckCollective = require('./bottleneck-collective').createBottleneckCollective({ japanese: japaneseLocalizationWorker, monetization, offline: offlineYoutubeWorker, native: nativeClips, seo, shortViewCheck: scheduleShortViewCheck,
  existingTriggers: { 4:()=>nativeClips.probe(), 10:probeTwitchMetadata, 16:()=>twitchHighlightDiscovery.start(), 20:()=>store.ping() },
  backlogStore:store,
  runtimeEvidence:collectiveRuntimeEvidence,
  accessibility:require('./accessibility-worker').createAccessibilityWorker({store,youtube:botYoutube('hana')}),
  localReadback:()=>store.seoReadbackCoverage('UC8C-RJ78JgAYHcNzptz2r7w'),
  archiveStatus:()=>twitchHighlightDiscovery.status().lastRunResult
});
let highlightRetryScanRunning = false;
async function scheduleDueHighlightRetries() {
  if (highlightRetryScanRunning) return;
  highlightRetryScanRunning = true;
  try {
    const drafts = await store.listDrafts();
    const timestamp = Date.now();
    for (const draft of drafts) {
      if (shouldRequeueStaleYoutubeUploadIntent(draft, timestamp)) {
        enqueueHighlightBatch(draft.id);
        continue;
      }
      if (draft.sourceType === 'twitch_vod' && draft.status === 'clip_retry_wait' &&
          !draft.youtubeVideoId && !singleClipUploadUncertain(draft) &&
          Date.parse(draft.nextClipAttemptAt || '') <= timestamp) {
        enqueueClipProcessing(draft.id);
        continue;
      }
      if (shouldRequeueTwitchSegmentDurationFailure(draft)) {
        const retryAt = new Date(timestamp).toISOString();
        await store.updateDraft(draft.id, {
          status: 'clip_retry_wait',
          productionState: 'retry_scheduled',
          nextClipAttemptAt: retryAt,
          twitchSegmentDurationRetryAt: retryAt
        });
        console.warn('Requeued one Twitch highlight with invalid measured duration: ' + draft.id);
        enqueueHighlightBatch(draft.id);
        continue;
      }
      if (shouldPullForwardAllowedTwitchDownloadHost(draft)) {
        const retryAt = new Date(timestamp).toISOString();
        await store.updateDraft(draft.id, {
          status: 'clip_retry_wait',
          productionState: 'retry_scheduled',
          nextClipAttemptAt: retryAt,
          twitchDownloadHostAllowlistRetryAt: retryAt
        });
        console.warn('Pulled the corrected Twitch download-host batch forward once: ' + draft.id);
        enqueueHighlightBatch(draft.id);
        continue;
      }
      if (shouldRequeueUnexpectedTwitchDownloadHost(draft)) {
        const retryAt = new Date(timestamp).toISOString();
        await store.updateDraft(draft.id, {
          status: 'clip_retry_wait',
          productionState: 'retry_scheduled',
          nextClipAttemptAt: retryAt,
          twitchDownloadHostDiagnosticRetryAt: retryAt
        });
        console.warn('Requeued one failed Twitch download-host batch for diagnosis: ' + draft.id);
        enqueueHighlightBatch(draft.id);
        continue;
      }
      if (!shouldPullForwardTwitchMetadataRetry(draft, timestamp)) continue;
      const nextClipAttemptAt = new Date(timestamp + 60 * 1000).toISOString();
      await store.updateDraft(draft.id, { nextClipAttemptAt });
      console.info('Moved Twitch metadata retry for batch ' + draft.id + ' forward to ' + nextClipAttemptAt);
    }
    findDueHighlightRetries(drafts, timestamp).forEach((draft) => enqueueHighlightBatch(draft.id));
  } catch (error) {
    console.error('Failed to scan scheduled highlight retries:', error.message);
  } finally {
    highlightRetryScanRunning = false;
  }
}
const highlightRetryTimer = setInterval(() => { void scheduleDueHighlightRetries(); void approvedPreviewJob.run(); void approvedEvidencePublication.run(); }, 30 * 1000);
highlightRetryTimer.unref();

app.get('/', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.get('/healthz', async (_req, res) => {
  try {
    await bottleneckCollective.delegate(20);
    channelTagWorker.schedule();
    bottleneckCollective.delegate(9);
    bottleneckCollective.delegate(12);
    monetization.schedule();
    market.schedule();
    res.json({ ok: true, database: 'connected' });
  } catch {
    res.status(503).json({ ok: false, database: 'unavailable' });
  }
});

// TikTok pulls this temporary file after an owner explicitly sends a Short.
// The URL is signed, expires, and contains no account credentials.
app.get('/tiktok-media/:filename', (req, res, next) => {
  if (!process.env.TIKTOK_VERIFICATION_FILENAME || !process.env.TIKTOK_VERIFICATION_CONTENT ||
      req.params.filename !== process.env.TIKTOK_VERIFICATION_FILENAME) return next();
  res.set('Cache-Control', 'no-store');
  res.type('text/plain').end(process.env.TIKTOK_VERIFICATION_CONTENT);
});

app.get('/tiktok-media/:id/:expires/:signature.mp4', (req, res) => {
  const { id, expires, signature } = req.params;
  if (!/^[a-f0-9-]{36}$/.test(id) || !/^\d{10}$/.test(expires) ||
      Number(expires) < Date.now() / 1000 || Number(expires) > Date.now() / 1000 + 2 * 60 * 60 ||
      !keysMatch(signature, tiktokMediaSignature(id, expires))) {
    return res.status(404).end();
  }
  res.set('Cache-Control', 'no-store');
  res.type('mp4');
  res.sendFile(tiktokMediaPath(id), (error) => {
    if (error && !res.headersSent) res.status(error.status || 404).end();
  });
});

app.get('/api/admin/session', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ authenticated: Boolean(req.session?.adminAuthenticated) });
});

app.post('/api/admin/login', (req, res, next) => {
  const clientKey = req.ip || req.socket?.remoteAddress || 'unknown';
  const limit = adminLoginProtection.check(clientKey);
  if (limit.blocked) {
    res.set('Retry-After', String(limit.retryAfterSeconds));
    return res.status(429).json({ error: 'Too many failed login attempts. Try again later.',
      retryAfterSeconds: limit.retryAfterSeconds, requestId: req.requestId });
  }
  if (!keysMatch(req.body?.key, process.env.ADMIN_KEY)) {
    adminLoginProtection.recordFailure(clientKey);
    return res.status(401).json({ error: 'Incorrect admin key' });
  }
  adminLoginProtection.clear(clientKey);
  req.session.regenerate((error) => {
    if (error) return next(error);
    req.session.adminAuthenticated = true;
    req.session.save((saveError) => {
      if (saveError) return next(saveError);
      res.json({ ok: true });
    });
  });
});

app.post('/api/admin/logout', admin, (req, res, next) => {
  req.session.destroy((error) => {
    if (error) return next(error);
    res.clearCookie('connect.sid');
    res.json({ ok: true });
  });
});

app.get('/api/youtube/status', admin, async (_req, res, next) => {
  try {
    const [connected, canApprove, analyticsReadAccess, syncState] = await Promise.all([
      youtube.isConnected(), youtube.canApprove(), youtube.hasAnalyticsReadAccess(), store.getSeoSyncState()
    ]);
    res.json({ connected, canApprove, analyticsReadAccess,
      analyticsNeedsReconnect: syncState.youtubeSearchAnalyticsNeedsReconnect === true });
  } catch (error) {
    next(error);
  }
});

app.get('/api/offline-youtube/status', admin, (_req, res) => { res.set('Cache-Control','no-store'); res.json(offlineYoutubeWorker.status()); });

const cloudInbox=require('./cloud-original-inbox').createCloudInbox({store,video,youtube:botYoutube('cloud_intake'),
 canRender:()=>require('./offline-youtube-worker').offlineMode(twitchHighlightDiscovery.status(),Date.now())==='offline'&&(!store.pool||store.pool.waitingCount===0)});
const cloudOwnerOAuth=require('./cloud-owner-oauth');
const cloudOwnerSession=(req,res,next)=>req.session?.adminAuthenticated===true?next():res.status(401).send('Sign in to the AmaanaYT owner dashboard first.');
app.get('/cloud-originals/connect',(req,res,next)=>{
 res.set('Cache-Control','no-store');
 if(req.session?.adminAuthenticated!==true)return res.redirect(303,'/?connect=dropbox');
 next();
},async(req,res,next)=>{
 try{
  res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');
  const grant=await store.getCloudOwnerGrant();
  const connected=grant?.appFolderConfirmed===true&&Boolean(grant.refresh);
  res.type('html').send('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AmaanaYT Dropbox</title><link rel="stylesheet" href="/edit-review.css"><main><h1>AmaanaYT · Dedicated Dropbox</h1><p>'+(connected?'A renewable grant is stored. Reconnect only if needed.':'No dedicated grant stored.')+'</p><p>Enable only files.metadata.read and files.content.read. Allow PKCE/public clients in Dropbox if required. Register the redirect URI:</p><p><code>'+cloudOwnerOAuth.REDIRECT+'</code></p><form id="cloudConnect" method="post" action="/cloud-originals/connect"><label>Dropbox app key <input name="key" required maxlength="80" autocomplete="off" autocapitalize="none" spellcheck="false"></label><p><label><input type="checkbox" name="folder" value="yes" required> This is my dedicated AmaanaYT App Folder app, not Full Dropbox.</label></p><button id="cloudConnectButton" type="button" disabled>Connect Dropbox</button><p id="cloudConnectStatus" role="status">Loading secure connection controls…</p></form><script src="/cloud-owner-connect-v1.js" defer></script><p>No app secret or refresh token is requested. Discovery only; no automatic upload is enabled here.</p><p><a href="/">Owner dashboard</a></p></main></html>');
 }catch(error){next(error);}
});
app.post('/cloud-originals/connect',cloudOwnerSession,(req,res)=>{
 res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');
 const error=cloudOwnerOAuth.validateSignedForm({origin:req.get('origin'),folder:req.body?.folder,token:req.body?.csrf,sessionId:req.sessionID,secret:process.env.SESSION_SECRET});
 if(error)return res.status(403).type('html').send('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><main><h1>Dropbox connection</h1><p>'+error+'</p><p><a href="/cloud-originals/connect">Return to connection form</a></p></main></html>');
 try{
  const flow=cloudOwnerOAuth.begin(req.body.key);
  req.session.cloudOwnerOAuth=flow.pending;
  req.session.save(error=>error?res.status(503).send('Session unavailable.'):res.redirect(303,flow.url));
 }catch{return res.status(400).send('Invalid app key.');}
});
app.post('/api/cloud-originals/connect',cloudOwnerSession,async(req,res)=>{
 res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');
 const error=cloudOwnerOAuth.validateJsonConnect({origin:req.get('origin'),fetchSite:req.get('sec-fetch-site'),header:req.get('x-amaana-cloud-connect'),contentType:req.get('content-type'),folder:req.body?.folder,key:req.body?.key});
 if(error){
  console.info(JSON.stringify({event:'amaana_cloud_connect',stage:'start',state:error}));
  return res.status(400).json({error});
 }
 try{
  const flow=cloudOwnerOAuth.begin(req.body.key);
  req.session.cloudOwnerOAuth=flow.pending;
  await new Promise((resolve,reject)=>req.session.save(e=>e?reject(e):resolve()));
  console.info(JSON.stringify({event:'amaana_cloud_connect',stage:'start',state:'authorization_url_ready'}));
  return res.json({authorizationUrl:flow.url});
 }catch{
  console.warn(JSON.stringify({event:'amaana_cloud_connect',stage:'start',state:'session_or_flow_unavailable'}));
  return res.status(503).json({error:'session_or_flow_unavailable'});
 }
});
app.get('/cloud-originals/callback',cloudOwnerSession,async(req,res)=>{
 res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');
 const pending=req.session.cloudOwnerOAuth;
 delete req.session.cloudOwnerOAuth;
 try{
  await new Promise((resolve,reject)=>req.session.save(error=>error?reject(error):resolve()));
  const grant=await cloudOwnerOAuth.exchange({pending,state:req.query.state,code:req.query.code});
  await store.saveCloudOwnerGrant(grant);
  console.info(JSON.stringify({event:'amaana_cloud_connect',stage:'callback',state:'renewable_grant_saved'}));
  return res.redirect(303,'/cloud-originals/connect');
 }catch{console.warn(JSON.stringify({event:'amaana_cloud_connect',stage:'callback',state:'authorization_exchange_failed'}));return res.status(400).send('Dropbox connection could not be completed. Return to the connection page and retry.');}
});
app.get('/api/cloud-originals/status',admin,(_req,res)=>{
 res.set('Cache-Control','no-store');res.json(cloudInbox.status());
});
const cloudPublication=require('./cloud-publication').createCloudPublication({store,youtube:botYoutube('cloud_publication')});
app.get('/api/cloud-publication/status',admin,(_req,res)=>{
 res.set('Cache-Control','no-store');res.json(cloudPublication.status());
});
const pippin=require('./pippin-publication-readback').createPippin({store,youtube:botYoutube('pippin')});
app.get('/api/pippin/status',admin,async(_req,res,next)=>{
 try{res.set('Cache-Control','no-store');res.json(await pippin.status());}catch(error){next(error);}
});
const bloom=require('./bloom-local-growth').createBloom({store,youtube:botYoutube('bloom')});
app.get('/api/bloom/status',admin,async(_req,res,next)=>{
 try{res.set('Cache-Control','no-store');res.json(await bloom.status());}catch(error){next(error);}
});
const orbit=require('./orbit-recommendation').createOrbit({store,youtube:botYoutube('orbit')});
app.get('/api/orbit/status',admin,async(_req,res,next)=>{
  try{res.set('Cache-Control','no-store');res.json(await orbit.status());}catch(error){next(error);}
});
const sentinel=require('./sentinel-reputation').createSentinel({store});
app.get('/api/sentinel/status',admin,async(_req,res,next)=>{
  try{res.set('Cache-Control','no-store');res.json(await sentinel.status());}catch(error){next(error);}
});
app.get('/sentinel',admin,(_req,res)=>{
  res.set('Cache-Control','no-store');
  res.type('html').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sentinel reputation watch</title><link rel="stylesheet" href="/edit-review.css"></head><body><main><h1>Sentinel · Saevond reputation watch</h1><p>Daily public-source checks. Findings are unverified keyword signals, not established facts. Unavailable sources do not establish absence of mentions.</p><p><a href="/api/sentinel/status">Read latest reputation report and source links</a> · <a href="/">AmaanaYT dashboard</a></p></main></body></html>');
});
app.get('/api/lens/owned-moment-review', admin, (_req, res) => {
 res.set('Cache-Control','private, no-store');
 res.set('Referrer-Policy','no-referrer');
 return res.json(bottleneckCollective.ownerMomentReview());
});
app.get('/api/collective/status', admin, async (_req, res, next) => {
  try { res.set('Cache-Control', 'no-store'); res.json(await bottleneckCollective.status()); } catch (error) { next(error); }
});
app.get('/api/native-clips/status', admin, (_req, res) => res.json(nativeClips.status()));

 // Private owner-only HD preview. The upload is supplied by the owner;
 // the YouTube API confirms channel ownership, not a byte-for-byte source match.
const ownedHdUpload=multer({dest:uploadDir,limits:{fileSize:128*1024*1024,files:1,fields:3,fieldSize:1024,parts:4},
 fileFilter:(_req,file,cb)=>cb(null,file.mimetype.startsWith('video/'))});
let ownedHdBusy=false;
const quickRemix=require('./quick-remix');
const quickRemixSeo=require('./quick-remix-seo');
let remixResult=null;
async function clearRemixResult(){
 const old=remixResult;remixResult=null;
 if(old){clearTimeout(old.timer);await old.prepared.cleanup();}
}
app.get('/quick-remix',(req,res)=>{
 res.set('Cache-Control','private, no-store');
 if(req.session?.adminAuthenticated!==true)return res.redirect(303,'/');
 return res.type('html').send(quickRemix.PAGE);
});
app.post('/quick-remix',cloudOwnerSession,async(req,res)=>{
 res.set('Cache-Control','private, no-store');
 res.set('Referrer-Policy','no-referrer');
 if(req.get('origin')!=='https://amaana-yt.onrender.com')return res.status(403).send('Open the official Quick Remix page directly.');
 const id=quickRemix.parseShort(req.body?.link),mode=req.body?.mode;
 if(!id||!['full','highlight'].includes(mode))return res.status(400).send('Paste a valid YouTube Short link and choose an edit.');
 if(ownedHdBusy)return res.status(409).send('A preview is already active.');
 ownedHdBusy=true;
 let prepared;
 const canRender=()=>!res.destroyed&&require('./offline-youtube-worker').offlineMode(twitchHighlightDiscovery.status(),Date.now())==='offline'&&(!store.pool||store.pool.waitingCount===0);
 try{
  await clearRemixResult();
  const live=await botYoutube('quick_remix').getVideo(id);
  if(live?.id!==id||live.snippet?.channelId!=='UC8C-RJ78JgAYHcNzptz2r7w'||live.status?.privacyStatus!=='public'||live.snippet?.liveBroadcastContent!=='none')return res.status(403).send('Owned completed public video required.');
  const record=await store.getSeoVideo(id).catch(()=>null);
  const pkg=quickRemixSeo.buildPackage(live,record,mode);
  try{
   prepared=await quickRemix.prepare({id,mode,store,video,root:uploadDir,canRender,checkOwner:async checked=>checked===id});
  }catch(error){
   if(!res.destroyed)return res.type('html').send(quickRemixSeo.resultPage(pkg,{reason:error.quickRemixStatus?error.message:'Original media or rendering unavailable.'}));
   return;
  }
  if(res.destroyed){await prepared.cleanup();prepared=null;return;}
  const token=crypto.randomBytes(24).toString('hex');
  const timer=setTimeout(()=>{if(remixResult?.token===token)void clearRemixResult().catch(()=>{});},600000);
  timer.unref();
  remixResult={token,id,sessionId:req.sessionID,prepared,timer,expires:Date.now()+600000};
  prepared=null;
  return res.type('html').send(quickRemixSeo.resultPage(pkg,{token}));
 }catch(error){
  if(prepared)await prepared.cleanup().catch(()=>{});
  if(!res.headersSent&&!res.destroyed)res.status(422).type('text').send('Preparation unavailable: check ownership, YouTube authorization and quota.');
 }finally{ownedHdBusy=false;}
});
app.get('/quick-remix/media/:token',cloudOwnerSession,async(req,res)=>{
 res.set('Cache-Control','private, no-store');res.set('Referrer-Policy','no-referrer');
 const result=remixResult;
 if(!result||result.sessionId!==req.sessionID||result.token!==req.params.token||Date.now()>=result.expires)return res.status(404).send('Private video expired. Prepare it again.');
 if(ownedHdBusy)return res.status(409).send('A preview is already active.');
 ownedHdBusy=true;clearTimeout(result.timer);remixResult=null;
 res.download(result.prepared.output,'saevond-remix-'+result.id+'.mp4',{dotfiles:'allow'},async error=>{
  try{await result.prepared.cleanup();}catch{}finally{ownedHdBusy=false;}
  if(error&&!res.headersSent)res.status(503).send('Video transfer unavailable. Prepare it again.');
 });
});
app.get('/youtube-hd-preview',admin,(_req,res)=>{
 res.set('Cache-Control','private, no-store');
 res.type('html').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AmaanaYT HD preview</title><link rel="stylesheet" href="/edit-review.css"></head><body><main><h1>Private YouTube HD preview</h1><p>Supply an original HD media file you control. This does not download from YouTube or publish a video. Landscape footage is fitted to a vertical canvas, not represented as native portrait detail.</p><form action="/api/youtube-hd-preview" method="post" enctype="multipart/form-data"><p><label>Owned YouTube video ID <input name="videoId" required minlength="11" maxlength="11"></label></p><p><label>Original video (128 MiB maximum) <input type="file" name="video" accept="video/*" required></label></p><p><label>Selection <select name="selection"><option value="auto">Automatic motion-ranked excerpt (beginning, middle, end)</option><option value="manual">Manual window</option></select></label></p><p><label>Start in seconds <input type="number" name="start" min="0" step="0.1" value="0" required></label></p><p><label>Duration in seconds <input type="number" name="length" min="10" max="60" value="10" required></label></p><button type="submit">Render private preview</button></form><p><a href="/">Dashboard</a></p></main></body></html>');
});
app.post('/api/youtube-hd-preview',admin,(req,res,next)=>{
 if(req.get('origin')!=='https://amaana-yt.onrender.com')return res.status(403).json({error:'Same-origin owner request required'});
 if(ownedHdBusy)return res.status(409).json({error:'HD preview already active'});
 ownedHdBusy=true;
 ownedHdUpload.single('video')(req,res,async error=>{
  let work;
  const cleanup=async()=>{try{if(req.file?.path)await fs.promises.rm(req.file.path,{force:true});
    if(work)await fs.promises.rm(work,{recursive:true,force:true});}finally{ownedHdBusy=false;}};
  try{
   if(error||!req.file){await cleanup();return res.status(400).json({error:'A supported original video up to 128 MiB is required'});}
   const id=String(req.body.videoId||''),selection=req.body.selection||'manual';
   let start=Number(req.body.start),length=Number(req.body.length);
   if(!/^[A-Za-z0-9_-]{11}$/.test(id)||!['auto','manual'].includes(selection)||selection==='manual'&&(!Number.isFinite(start)||start<0||!Number.isFinite(length)||length<10||length>60)){await cleanup();return res.status(400).json({error:'Invalid owned video ID or clip window'});}
   const live=await callYouTubeDataApi(store,()=>youtube.getVideo(id));
   if(live?.id!==id||live.snippet?.channelId!=='UC8C-RJ78JgAYHcNzptz2r7w'||live.status?.privacyStatus!=='public'||live.snippet?.liveBroadcastContent!=='none'){
    await cleanup();return res.status(403).json({error:'Owned completed public video could not be verified'});}
   work=await fs.promises.mkdtemp(path.join(uploadDir,'.owned-hd-preview-'));
   const output=path.join(work,'preview.mp4');
   const plan=selection==='auto'?await video.planOwnedHdShort(req.file.path):null;
   if(plan){start=plan.start;length=plan.length;}
   const receipt=await video.renderOwnedHdShort(req.file.path,output,{start,length});
   console.info(JSON.stringify({event:'amaana_owned_hd_preview',...receipt,selection,plan,sourceBytesIdentityVerified:false}));
   if(res.destroyed){await cleanup();return;}
   res.set('Cache-Control','private, no-store');res.set('X-Amaana-Source-Identity','owner-supplied-unverified-bytes');
   res.set('X-Amaana-HD-Layout',receipt.layout);res.type('mp4').sendFile(output,{dotfiles:'allow'},async err=>{
    await cleanup().catch(()=>{});
    if(err&&!res.headersSent)next(err);
   });
  }catch(e){await cleanup().catch(()=>{});if(!res.headersSent)res.status(422).json({error:'Preview unavailable: verify HD original, ownership, quota and clip duration'});}
 });
});

app.get('/edit-review', admin, async (_req,res,next)=>{
  try{
    const states=await ownerEditReview.status();
    res.set('Cache-Control','private, no-store');
    res.type('html').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AmaanaYT private review</title><link rel="stylesheet" href="/edit-review.css"></head><body><main><h1>AmaanaYT — private edit review</h1><p>Actual owned Twitch footage. These are regenerated benchmark previews, not verified viral performers.</p><p><a href="/edit-review">Refresh status</a> · <a href="/">Dashboard</a></p>'+[['fast','10-second tempo edit'],['hd','20-second HD audio edit']].map(([k,title])=>'<section><h2>'+title+'</h2><p>Status: '+states[k]+'</p>'+(states[k]==='ready'?'<video controls playsinline preload="metadata" src="/api/edit-review/'+k+'.mp4"></video>':'<p>Playback becomes available only after validation.</p>')+'</section>').join('')+'</main></body></html>');
  }catch(e){next(e);}
});
app.get('/edit-review.css',(_req,res)=>res.type('css').send('body{font-family:system-ui;background:#14161b;color:#f5f5f5;margin:0}main{max-width:720px;margin:auto;padding:20px}video{width:100%;max-width:360px;max-height:70vh;background:#000}a{color:#9dc8ff}section{padding:12px 0;border-top:1px solid #555}'));
app.get('/api/edit-review/:kind.mp4',admin,async(req,res,next)=>{
  try{
    const file=await ownerEditReview.available(req.params.kind);
    if(!file)return res.status(404).end();
    res.set('Cache-Control','private, no-store');
    res.type('mp4').sendFile(file,{dotfiles:'allow'},error=>{if(error&&!res.headersSent)res.status(error.status||404).end();});
  }catch(e){next(e);}
});

app.get('/evidence-preview',admin,async(_req,res,next)=>{
 try{
  const state=await evidencePreview.status();
  res.set('Cache-Control','private, no-store');
  res.type('html').send('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AmaanaYT selected gameplay preview</title><link rel="stylesheet" href="/edit-review.css"></head><body><main><h1>Selected gameplay Short</h1><p>Owner-only preview of an evidence-selected moment. Original audio; no fabricated events or publication.</p><p>Status: '+state+'</p>'+(state==='ready'?'<video controls playsinline preload="metadata" src="/api/evidence-preview.mp4"></video>':'<p>Playback requires successful source and media validation.</p><form method="post" action="/evidence-preview/render"><button type="submit">Render owner preview</button></form>')+'<p><a href="/evidence-preview">Refresh status</a> · <a href="/">Dashboard</a></p></main></body></html>');
 }catch(e){next(e);}
});
app.post('/evidence-preview/render',admin,(req,res)=>{
 if(req.get('origin')!=='https://amaana-yt.onrender.com')return res.status(403).json({error:'Same-origin owner request required'});
 void evidencePreview.run().catch(()=>console.warn('Owner preview unavailable'));
 res.redirect(303,'/evidence-preview');
});
app.get('/api/evidence-preview.mp4',admin,async(_req,res,next)=>{
 try{const file=await evidencePreview.available();if(!file)return res.status(404).end();
 res.set('Cache-Control','private, no-store');res.type('mp4').sendFile(file,{dotfiles:'allow'},e=>{if(e&&!res.headersSent)res.status(e.status||404).end();});}catch(e){next(e);}
});

app.get('/api/live-gameplay/status', admin, (_req, res) => {
  const vision = video.gameplayVisionStatus();
  console.info(JSON.stringify({ event: 'live_gameplay_readiness_checked', enabled: vision.enabled,
    providers: vision.configuredProviders, unavailableReason: vision.unavailableReason || null,
    checkedAt: new Date().toISOString() }));
  res.set('Cache-Control', 'no-store');
  res.json({ enabled: vision.enabled, explicitlyDisabled: vision.explicitlyDisabled,
    configuredProviders: vision.configuredProviders, unavailableReason: vision.unavailableReason || null });
});

app.get('/api/live-gameplay/keepalive', admin, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  console.info(JSON.stringify({ event: 'live_screen_capture_keepalive', at: new Date().toISOString() }));
  res.json({ ok: true });
});

app.post('/api/live-gameplay/analyze', admin, async (req, res, next) => {
  try {
    const vision = video.gameplayVisionStatus();
    if (!vision.enabled) return res.status(503).json({
      error: vision.explicitlyDisabled
        ? 'Gameplay screening is disabled in Render.'
        : 'Configure a gameplay vision provider in Render before starting live analysis.'
    });
    const sessionKey = String(req.sessionID || 'admin-session');
    const timestamp = Date.now();
    const previous = lastLiveScreenAnalysisBySession.get(sessionKey) || 0;
    if (timestamp - previous < LIVE_SCREEN_MIN_ANALYSIS_INTERVAL_MS) {
      res.set('Retry-After', String(Math.ceil((LIVE_SCREEN_MIN_ANALYSIS_INTERVAL_MS - (timestamp - previous)) / 1000)));
      return res.status(429).json({ error: 'Live gameplay analysis is already running; wait for the next sample.' });
    }
    const frames = req.body?.frames;
    if (!Array.isArray(frames) || frames.length < 3 || frames.length > 8 ||
        frames.some((frame) => !frame || frame.mimeType !== 'image/jpeg' ||
          typeof frame.data !== 'string' || frame.data.length > 500000 ||
          !Number.isFinite(Number(frame.timestampSeconds)) || Number(frame.timestampSeconds) < 0)) {
      return res.status(400).json({ error: 'Send three to eight timestamped JPEG samples from the shared game window.' });
    }
    lastLiveScreenAnalysisBySession.set(sessionKey, timestamp);
    const assessment = await analyzeGameplayFrames(frames);
    const markers = assessment.verified === true ? (assessment.eventMarkers || []).map((marker) => ({
      ...marker,
      captureProof: signLiveCaptureProof(marker, assessment)
    })) : [];
    console.info(JSON.stringify({
      event: 'live_gameplay_screen_analysis',
      verified: assessment.verified === true,
      provider: cleanText(assessment.provider, 40),
      model: cleanText(assessment.model, 80),
      sampledFrames: assessment.totalFrames,
      activeGameplayFrames: assessment.activeGameplayFrames,
      eventMarkers: markers.length,
      scannedAt: new Date().toISOString()
    }));
    res.set('Cache-Control', 'no-store');
    res.json({
      verified: assessment.verified === true,
      confidence: assessment.confidence,
      totalFrames: assessment.totalFrames,
      activeGameplayFrames: assessment.activeGameplayFrames,
      gameName: assessment.gameName,
      provider: assessment.provider,
      model: assessment.model,
      eventEvidence: assessment.eventEvidence,
      eventMarkers: markers
    });
  } catch (error) {
    console.error(JSON.stringify({ event: 'live_gameplay_screen_analysis_failed',
      code: cleanText(error.code || '', 80) || null,
      provider: cleanText(error.provider || '', 40) || null,
      status: Number(error.status) || null,
      message: cleanText(error.message, 180), scannedAt: new Date().toISOString() }));
    next(error);
  }
});

app.post('/api/live-gameplay/capture-draft', admin, (req, res, next) => {
  liveCaptureUpload.array('segments', MAX_CAPTURE_SEGMENTS)(req, res, async (uploadError) => {
    if (uploadError) {
      const status = uploadError.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(status).json({ error: status === 413
        ? 'A live gameplay segment exceeded the 40 MB limit.'
        : 'Upload one to four screen-capture video segments.' });
    }
    const uploadedFiles = Array.isArray(req.files) ? req.files : [];
    let combinedPath;
    let shortPath;
    let intentId;
    try {
      if (!uploadedFiles.length) return res.status(400).json({ error: 'Captured gameplay segments are required.' });
      let segmentWindows;
      try { segmentWindows = JSON.parse(String(req.body?.segmentWindows || '')); }
      catch { return res.status(400).json({ error: 'Live capture segment timing is invalid.' }); }
      if (!Array.isArray(segmentWindows) || segmentWindows.length !== uploadedFiles.length) {
        return res.status(400).json({ error: 'Live capture timing does not match the uploaded segments.' });
      }
      const proof = verifyLiveCaptureProof(req.body?.captureProof);
      usedLiveCaptureProofs.set(proof.nonce, Date.now());
      const media = await Promise.all(uploadedFiles.map((file) => video.inspectMedia(file.path)));
      const plan = planScreenCaptureShort(segmentWindows, media.map((item) => Number(item.durationSeconds)),
        proof.offsetSeconds);
      const selectedFiles = uploadedFiles.slice(plan.firstIndex, plan.lastIndex + 1);
      const temporaryId = crypto.randomUUID();
      combinedPath = path.join(uploadDir, `${temporaryId}-capture.mp4`);
      shortPath = path.join(uploadDir, `${temporaryId}-short.mp4`);
      await video.combineLiveScreenSegments(selectedFiles.map((file) => file.path), combinedPath);
      await video.shortFromHighlight(combinedPath, plan.clipStartSeconds, plan.durationSeconds, shortPath);
      await video.validateShort(shortPath, plan.durationSeconds);

      const label = gameplayEventLabel(proof.eventType, proof.evidence);
      const title = cleanText(`${proof.gameName ? proof.gameName + ' | ' : ''}${label} moment`, 100);
      const description = [
        `A ${label.toLowerCase()} moment detected from the gameplay window shared by the channel owner.`,
        `Visible evidence: ${proof.evidence}`,
        'This clip was uploaded privately for owner review.',
        '', '#Saevond #Gaming #Shorts'
      ].join('\n');
      intentId = crypto.randomUUID();
      await store.addDraft({
        id: intentId,
        sourceType: 'live_screen_capture_short',
        status: 'uploading_private_to_youtube',
        title,
        eventType: proof.eventType,
        eventEvidence: proof.evidence,
        eventOffsetSeconds: proof.offsetSeconds,
        duration: plan.durationSeconds,
        gameName: proof.gameName,
        sourcePlatform: 'browser_screen_capture',
        visualGameplayVerification: {
          verified: true,
          confidence: proof.confidence,
          provider: proof.provider,
          model: proof.model,
          eventType: proof.eventType,
          evidence: proof.evidence,
          analyzedAt: new Date(proof.issuedAt).toISOString()
        },
        uploadIntentAt: new Date().toISOString(),
        createdAt: new Date().toISOString()
      });
      try {
        const uploaded = await youtube.uploadPrivate({
          filePath: shortPath,
          title,
          description,
          tags: ['@saevond', proof.gameName, label, 'gaming', 'Shorts'].filter(Boolean).slice(0, 10),
          madeForKids: false
        });
        const draft = await store.updateDraft(intentId, {
          youtubeVideoId: uploaded.id,
          youtubePrivacyStatus: 'private',
          status: 'awaiting_owner_approval',
          processedAt: new Date().toISOString(),
          error: null
        });
        console.info(JSON.stringify({ event: 'live_screen_capture_private_draft_ready',
          draftId: intentId, eventType: proof.eventType, provider: proof.provider,
          model: proof.model, scannedAt: new Date().toISOString() }));
        res.status(201).json({ id: draft.id, title: draft.title, status: draft.status });
      } catch (error) {
        const authFailure = /invalid_grant|invalid credentials|reconnect youtube|unauthenticated/i.test(String(error.message || ''));
        const state = authFailure ? 'upload_failed' : 'upload_outcome_unknown';
        await store.updateDraft(intentId, { status: state, error: cleanText(error.message, 300) });
        console.error(JSON.stringify({ event: 'live_screen_capture_private_upload_failed',
          draftId: intentId, state, error: cleanText(error.message, 180), scannedAt: new Date().toISOString() }));
        res.status(authFailure ? 409 : 503).json({ error: authFailure
          ? 'Reconnect YouTube in the owner dashboard. No private draft was confirmed.'
          : 'YouTube upload could not be confirmed. Check YouTube Studio before retrying this moment.' });
      }
    } catch (error) {
      next(error);
    } finally {
      uploadedFiles.forEach((file) => unlinkQuietly(file.path));
      unlinkQuietly(combinedPath);
      unlinkQuietly(shortPath);
    }
  });
});

app.get('/api/seo/status', admin, async (_req, res, next) => {
  try { res.set('Cache-Control', 'no-store'); res.json(await seo.status()); }
  catch (error) { next(error); }
});

app.get('/api/monetization/status', admin, async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  let inventory = null;
  try { inventory = await monetization.inventoryStatus(); }
  catch { inventory = { error: 'inventory_unavailable' }; }
  res.json({ ...monetization.status(), inventory });
});

app.get('/monetization/evidence',cloudOwnerSession,(_req,res)=>{
 res.set('Cache-Control','private, no-store');res.set('Referrer-Policy','no-referrer');
 res.type('html').send('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AmaanaYT revenue evidence</title><link rel="stylesheet" href="/edit-review.css"><main><h1>Monetization evidence</h1><p>Optional read-only Google authorization for actual historical ad performance. Does not enable ads or change video settings. Up to 200 videos per daily report; missing or zero metrics do not establish that ads are off.</p><p><a href="/auth/google?monetary=1">Authorize monetary analytics on the main Saevond channel</a></p><p><a href="/api/monetization/evidence">View private evidence report</a></p><p><a href="/">Return to dashboard</a></p></main></html>');
});
app.get('/api/monetization/evidence',cloudOwnerSession,async(_req,res,next)=>{
 try{
  res.set('Cache-Control','private, no-store');res.set('Referrer-Policy','no-referrer');
  const authorized=require('./monetary-evidence').hasMonetaryScope(await store.getTokens());
  res.json({authorized,report:authorized?await store.getMonetaryEvidenceReport():null,currentMonetizationVerified:false,automaticActivation:false});
 }catch(error){next(error);}
});
app.get('/api/monetization/studio-queue', admin, async (req,res,next) => {
  try {
    res.set('Cache-Control','no-store');
    const offset=Number(req.query.offset||0),limit=Number(req.query.limit||25);
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>50)
      return res.status(400).json({error:'Invalid queue page'});
    const queue=await monetization.studioQueue({offset,limit});
    if(!queue)return res.status(503).json({error:'Channel inventory unavailable'});
    res.json(queue);
  } catch(error){next(error);}
});

app.post('/api/monetization/scan', admin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!req.is('application/json')) return res.status(415).json({ error: 'JSON required' });
  if (!monetization.requestFullScan()) return res.status(409).json({ error: 'Monetization inventory is disabled' });
  res.status(202).json({ queued: true, authorizationBlocked: monetization.status().authorizationBlocked });
});

app.get('/api/seo/market', admin, async (req, res, next) => {
  try {
    const game = detectGame({ title: String(req.query.game || '') });
    if (!game) return res.status(400).json({ error: 'Recognized game is required' });
    res.set('Cache-Control', 'no-store');
    res.json({ game, snapshot: await store.getSeoMarketSnapshot(game) });
  } catch (error) { next(error); }
});

app.get('/api/seo/videos', admin, async (req, res, next) => {
  try {
    const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
    if (!Number.isSafeInteger(offset)) return res.status(400).json({ error: 'Invalid offset' });
    res.set('Cache-Control', 'no-store');
    res.json((await store.listSeoVideos(50, offset)).map((item) => ({
      ...item, audit: auditVideo(item)
    })));
  } catch (error) { next(error); }
});

app.post('/api/seo/google-search/import', admin, uploadGoogleSearchCsv, async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Select the Pages or Posts CSV exported from Search Console.' });
    }
    if (path.extname(req.file.originalname || '').toLowerCase() !== '.csv') {
      return res.status(400).json({ error: 'Extract the Search Console export and upload its Pages or Posts CSV file.' });
    }
    const periodStart = String(req.body?.periodStart || '');
    const periodEnd = String(req.body?.periodEnd || '');
    if (!isIsoDate(periodStart) || !isIsoDate(periodEnd) || periodStart > periodEnd) {
      return res.status(400).json({ error: 'Enter valid dates matching the Search Console report.' });
    }
    let snapshots;
    try {
      snapshots = parseGoogleSearchConsoleCsv(req.file.buffer.toString('utf8'));
    } catch (error) {
      return res.status(error.status || 400).json({ error: error.message });
    }
    const result = await store.saveGoogleSearchSnapshots(snapshots, periodStart, periodEnd);
    res.set('Cache-Control', 'no-store');
    res.json({
      periodStart, periodEnd, parsedCount: snapshots.length,
      savedCount: result.savedCount, skippedCount: result.skippedCount
    });
  } catch (error) { next(error); }
});

app.get('/api/seo/channel', admin, async (_req, res, next) => {
  try {
    const [channel, state, videos] = await Promise.all([
      youtube.channelSeo(), store.getSeoSyncState(), store.listSeoVideos(100)
    ]);
    if (state.channelId && state.channelId !== channel.id) {
      throw problem('Connected channel differs from the SEO catalog. Rescan before editing.', 409);
    }
    res.set('Cache-Control', 'no-store');
    res.json({
      id: channel.id, etag: channel.etag, title: channel.title, description: channel.description,
      keywords: channel.keywords, defaultLanguage: channel.defaultLanguage,
      localizations: channel.localizations,
      japaneseSuggestion: suggestJapaneseChannelLocalization({ title: channel.title, description: channel.description }),
      suggestions: channelSuggestions(videos.filter((video) => video.source?.channelId === channel.id)),
      audit: [
        ...(!channel.description.trim() ? ['Channel description is empty.'] :
          channel.description.trim().length < 80 ? ['Channel description is brief; review its topic and audience.'] : []),
        ...(!channel.keywords.trim() ? ['No channel keywords are set.'] : [])
      ]
    });
  } catch (error) { next(error); }
});

app.put('/api/seo/channel/localization/ja', admin, async (req, res, next) => {
  try {
    const localization = normalizeJapaneseChannelLocalization(req.body);
    const { id, etag } = req.body || {};
    if (typeof id !== 'string' || typeof etag !== 'string') {
      return res.status(400).json({ error: 'Refresh the channel before saving its Japanese localization' });
    }
    const state = await store.getSeoSyncState();
    if (state.channelId && state.channelId !== id) {
      throw problem('Connected channel differs from the SEO catalog. Rescan before editing.', 409);
    }
    const result = await youtube.updateJapaneseChannelLocalization({ id, etag }, localization);
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (error) {
    if (error.status === 400 || error.status === 409) return res.status(error.status).json({ error: error.message });
    next(error);
  }
});


app.get('/api/seo/localization/ja/autopilot', admin, async (_req, res, next) => {
  try {
    const state = await japaneseLocalizationWorker.getState();
    res.set('Cache-Control', 'no-store');
    res.json({
      enabled: state.enabled, status: state.status,
      dailyLimit: japaneseLocalizationWorker.dailyLimit,
      perRunLimit: japaneseLocalizationWorker.perRunLimit,
      updatesToday: state.updatesToday, totalUpdated: state.totalUpdated,
      lastRunStartedAt: state.lastRunStartedAt, lastRunFinishedAt: state.lastRunFinishedAt,
      lastRun: state.lastRun, lastError: state.lastError
    });
  } catch (error) { next(error); }
});

app.put('/api/seo/localization/ja/autopilot', admin, async (req, res, next) => {
  try {
    if (typeof req.body?.enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be true or false' });
    }
    if (req.body.enabled) {
      if (!process.env.SEO_AI_API_KEY || !process.env.SEO_AI_MODEL) {
        return res.status(503).json({ error: 'Configure SEO_AI_API_KEY and SEO_AI_MODEL before enabling Japanese autopilot' });
      }
      if (!await youtube.isConnected()) {
        return res.status(409).json({ error: 'Connect the YouTube owner account before enabling Japanese autopilot' });
      }
    }
    const state = await japaneseLocalizationWorker.getState();
    const updated = {
      ...state, enabled: req.body.enabled,
      status: req.body.enabled ? 'queued' : 'paused',
      lastError: null, retryAfter: null
    };
    await store.saveJapaneseLocalizationAutopilotState(updated);
    if (updated.enabled) japaneseLocalizationWorker.schedule(true);
    res.set('Cache-Control', 'no-store');
    res.json({
      enabled: updated.enabled, status: updated.status,
      dailyLimit: japaneseLocalizationWorker.dailyLimit,
      perRunLimit: japaneseLocalizationWorker.perRunLimit,
      updatesToday: updated.updatesToday, totalUpdated: updated.totalUpdated,
      lastRunStartedAt: updated.lastRunStartedAt, lastRunFinishedAt: updated.lastRunFinishedAt,
      lastRun: updated.lastRun, lastError: updated.lastError
    });
  } catch (error) { next(error); }
});

app.get('/api/seo/localization/ja/videos', admin, async (req, res, next) => {
  try {
    const offset = Math.max(0, Number.parseInt(req.query.offset, 10) || 0);
    if (!Number.isSafeInteger(offset) || offset > 100000) {
      return res.status(400).json({ error: 'Invalid video page offset' });
    }
    const page = await youtube.ownedVideosPage(offset, 10);
    const items = page.items.filter((video) => video.snippet?.channelId === page.channelId).map((video) => ({
      id: video.id, etag: video.etag || null,
      title: video.snippet?.title || '', description: video.snippet?.description || '',
      privacyStatus: video.status?.privacyStatus || 'unknown',
      defaultLanguage: video.snippet?.defaultLanguage || null,
      localization: video.localizations?.ja || null
    }));
    res.set('Cache-Control', 'no-store');
    res.json({ offset, total: page.total, pageSize: 10, uploadsRead: true, items });
  } catch (error) { next(error); }
});

app.put('/api/seo/videos/:id/localization/ja', admin, async (req, res, next) => {
  try {
    if (!/^[A-Za-z0-9_-]{11}$/.test(req.params.id)) {
      return res.status(400).json({ error: 'Invalid video ID' });
    }
    if (typeof req.body?.etag !== 'string' || !req.body.etag) {
      return res.status(400).json({ error: 'Refresh the video before saving its Japanese localization' });
    }
    const result = await youtube.updateJapaneseVideoLocalization({
      id: req.params.id, etag: req.body.etag
    }, req.body);
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (error) {
    if ([400, 403, 404, 409].includes(error.status)) return res.status(error.status).json({ error: error.message });
    next(error);
  }
});

app.put('/api/youtube/playlists/:playlistId/localization/ja', admin, async (req, res, next) => {
  try {
    if (typeof req.body?.etag !== 'string' || !req.body.etag) {
      return res.status(400).json({ error: 'Refresh the playlist before saving its Japanese localization' });
    }
    const result = await youtube.updateJapanesePlaylistLocalization({
      id: req.params.playlistId, etag: req.body.etag
    }, req.body);
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (error) {
    if ([400, 403, 404, 409].includes(error.status)) return res.status(error.status).json({ error: error.message });
    next(error);
  }
});

app.post('/api/seo/playlist-coverage/reconcile', admin, async (_req, res, next) => {
  try {
    const report = await playlistAuto.reconcilePlaylistCoverage();
    if (report.requeuedCount) seo.schedule(true);
    res.set('Cache-Control', 'no-store');
    res.json(report);
  } catch (error) { next(error); }
});

app.post('/api/seo/backfill', admin, async (req, res, next) => {
  try {
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
    res.json(await seo.setBackfill(req.body.enabled, req.body.restart === true));
  } catch (error) { next(error); }
});

app.put('/api/seo/videos/:id/context', admin, async (req, res, next) => {
  try {
    if (!/^[a-zA-Z0-9_-]{11}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid video ID' });
    const current = await store.getSeoVideo(req.params.id);
    if (!current) return res.status(404).json({ error: 'Video not found in the channel catalog' });
    const context = normalizeContext(req.body, current.source.durationSeconds);
    await store.updateSeoContext(req.params.id, context);
    seo.schedule(true);
    res.json({ queued: true, videoId: req.params.id });
  } catch (error) {
    if (error.message.startsWith('Marker ') || error.message.startsWith('markers ') ||
        error.message.startsWith('Primary keyword ')) {
      return res.status(400).json({ error: error.message });
    }
    next(error);
  }
});

app.post('/api/seo/videos/:id/regenerate', admin, async (req, res, next) => {
  try {
    if (!/^[a-zA-Z0-9_-]{11}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid video ID' });
    const current = await store.getSeoVideo(req.params.id);
    if (!current) return res.status(404).json({ error: 'Video not found in the channel catalog' });
    await store.updateSeoContext(req.params.id, current.context);
    seo.schedule(true);
    res.json({ queued: true, videoId: req.params.id });
  } catch (error) { next(error); }
});

app.get('/api/twitch/status', admin, async (_req, res, next) => {
  try {
    res.json(await twitch.connectionStatus());
  } catch (error) {
    next(error);
  }
});

app.get('/api/twitch/stream-metadata/status',admin,async (_req,res,next)=>{
 try{res.set('Cache-Control','no-store');const state=await streamMetadataAutopilot.status();res.json({status:state?.status||'not_checked',checkedAt:state?.checkedAt||null,verifiedUpdates:state?.verifiedUpdates||0,fields:state?.fields||[],vodMetadataWriteSupported:false});}catch(error){next(error);}
});

app.get('/api/twitch/vod-discovery/status', admin, async (_req,res,next) => {
  try { res.set('Cache-Control','no-store');res.json(await twitchVodDiscovery.status()); }
  catch(error){next(error);}
});

app.get('/api/twitch/highlight-discovery/status', admin, async (_req, res, next) => {
  try {
    const gameplayVision = video.gameplayVisionStatus();
    res.set('Cache-Control', 'no-store');
    res.json({ ...twitchHighlightDiscovery.status(),
      gameplayScreeningEnabled: gameplayVision.enabled,
      gameplayVisionKeyConfigured: gameplayVision.configuredProviders.some((name) => name !== 'ollama'),
      gameplayVisionProviderConfigured: gameplayVision.configuredProviders.length > 0,
      gameplayVisionProviders: gameplayVision.configuredProviders,
      gameplayScreeningExplicitlyDisabled: gameplayVision.explicitlyDisabled,
      visualGameplayVerificationConfigured: gameplayVision.enabled,
      highlightAutoPublishEnabled: process.env.HIGHLIGHT_AUTO_PUBLISH === 'true',
      youtubeCanPublish: await youtube.canApprove() });
  } catch (error) {
    next(error);
  }
});

app.get('/api/twitch/live-scanner/keepalive', admin, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  console.info(JSON.stringify({ event: 'twitch_live_scanner_keepalive', at: new Date().toISOString() }));
  res.json({ ok: true });
});

app.post('/api/twitch/live-marker', admin, async (req, res, next) => {
  try {
    const eventType = cleanText(req.body?.eventType, 30);
    if (!['fight', 'rare_loot'].includes(eventType)) {
      return res.status(400).json({ error: 'eventType must be fight or rare_loot' });
    }
    const connection = await twitch.connectionStatus();
    if (!connection.connected) {
      return res.status(409).json({ error: connection.error || 'Connect Twitch in Amaana first' });
    }
    const result = await twitchHighlightDiscovery.markLiveMoment(eventType);
    if (result.status === 'not_live') {
      return res.status(409).json({ status: result.status,
        error: 'No active Twitch stream was found. Manual markers work during a Twitch live stream.' });
    }
    if (result.status === 'test_stream_skipped') {
      return res.status(409).json({ status: result.status, error: 'Test streams are not eligible for clip drafts.' });
    }
    return res.status(202).json({ ...result,
      message: 'Moment marked. Amaana will wait for the Twitch VOD to contain the full segment, then create a private YouTube Short draft for your review. This manual route does not call vidIQ or visual AI.' });
  } catch (error) {
    next(error);
  }
});

app.get('/api/tiktok/status', admin, async (_req, res, next) => {
  try {
    res.json(await tiktok.connectionStatus());
  } catch (error) { next(error); }
});

app.get('/auth/google', admin, async (req, res, next) => {
  try {
    const state = crypto.randomBytes(24).toString('hex');
    delete req.session.shortsOAuthState;
    const monetary=req.query.monetary==='1';
    if(monetary&&req.session.adminAuthenticated!==true)return res.status(401).send('Unlock owner dashboard first.');
    req.session.oauthState = state;
    req.session.monetaryOAuth=monetary;
    res.redirect(await youtube.authorizationUrl(state,monetary));
  } catch (error) {
    next(error);
  }
});

app.get('/auth/google/shorts', admin, async (req,res,next)=>{
  try {
    delete req.session.oauthState;
    delete req.session.monetaryOAuth;
    const state=crypto.randomBytes(24).toString('hex');
    req.session.shortsOAuthState=state;
    res.redirect(await shortsChannel.authorizationUrl(state));
  } catch(error){next(error);}
});
app.post('/api/youtube/shorts/verify',admin,async(_req,res,next)=>{
  try {res.set('Cache-Control','no-store');res.json(await shortsChannel.verifyPending());}catch(error){next(error);}
});
app.get('/api/youtube/shorts/status',admin,async(_req,res,next)=>{
  try {res.set('Cache-Control','no-store');res.json(await shortsChannel.status());}catch(error){next(error);}
});
app.post('/api/youtube/shorts/uploads',admin,upload.single('video'),async(req,res,next)=>{
  try {
    if(!req.file)return res.status(400).json({error:'A video file is required'});
    const b=req.body;
    if(!['true','false'].includes(b.madeForKids))return res.status(400).json({error:'Explicit madeForKids declaration required'});
    const receipt=await shortsChannel.uploadPrivate({requestId:b.requestId,expectedId:b.channelId,filePath:req.file.path,title:b.title,description:b.description,madeForKids:b.madeForKids==='true'});
    res.status(201).json(receipt);
  }catch(error){next(error);}finally{if(req.file)fs.unlink(req.file.path,()=>{});}
});
app.get('/api/youtube/shorts/uploads/:id',admin,async(req,res,next)=>{
  try {
    if(!/^[a-f0-9-]{36}$/i.test(req.params.id))return res.status(400).json({error:'Invalid request ID'});
    const receipt=await store.getShortsUpload(req.params.id);
    if(!receipt)return res.status(404).json({error:'No upload receipt'});
    res.json(receipt);
  }catch(error){next(error);}
});
app.get('/oauth2/callback', async (req, res, next) => {
  try {
    if(req.query.state && req.query.state===req.session.shortsOAuthState){
      delete req.session.shortsOAuthState;
      if(!req.session.adminAuthenticated)return res.status(401).send('Unlock dashboard before connecting Shorts.');
      if(!req.query.code)return res.status(400).send('Google did not return an authorization code.');
      try{
        const result=await shortsChannel.exchangeCode(req.query.code);
        return res.redirect(result.pending?'/?shorts=pending':'/?shorts=connected');
      }catch(error){
        return res.redirect('/?shorts=authorization_failed');
      }
    }
    if (!req.query.state || req.query.state !== req.session.oauthState) return res.status(400).send('Invalid OAuth state. Return to the dashboard and try connecting again.');
    if (!req.query.code) return res.status(400).send('Google did not return an authorization code.');
    const monetary=req.session.monetaryOAuth===true;
    delete req.session.monetaryOAuth;
    if(monetary){
      delete req.session.oauthState;
      if(req.session.adminAuthenticated!==true)return res.status(401).send('Unlock owner dashboard first.');
    }
    await youtube.exchangeCode(req.query.code,monetary);
    market.resetBackoff();
    await japaneseLocalizationWorker.resumeAfterYouTubeReconnect();
    await seo.resumeAfterYouTubeReconnect();
    channelTagWorker.resumeAfterYouTubeReconnect();
    monetization.resumeAfterYouTubeReconnect();
    delete req.session.oauthState;
    seo.schedule(true);
    market.schedule();
    res.redirect(monetary?'/monetization/evidence':'/?youtube=connected');
  } catch (error) {
    next(error);
  }
});

app.get('/auth/twitch', admin, async (req, res, next) => {
  try {
    const state = crypto.randomBytes(24).toString('hex');
    const connection=await twitch.connectionStatus();
    const inventory=await store.getTwitchVodDiscoveryState();
    if(connection.connected&&inventory?.ownerId&&connection.ownerId!==inventory.ownerId)throw Error('Twitch account mismatch; existing VOD inventory preserved');
    const expectedOwnerId=inventory?.ownerId||connection.ownerId||null;
    const broadcast=req.query.broadcast==='1'||connection.broadcastManagementAuthorized===true;
    if(req.query.broadcast==='1'&&!expectedOwnerId)throw Error('Connect your Twitch account before granting broadcast management');
    req.session.twitchOauthState = state;
    req.session.twitchOauthGrant={broadcast,expectedOwnerId};
    res.redirect(twitch.authorizationUrl(state,{broadcast}));
  } catch (error) {
    next(error);
  }
});

app.get('/oauth/twitch/callback', async (req, res, next) => {
  try {
    if (!req.query.state || req.query.state !== req.session.twitchOauthState) {
      return res.status(400).send('Invalid Twitch OAuth state. Return to the dashboard and try connecting again.');
    }
    if (!req.query.code) return res.status(400).send('Twitch did not return an authorization code.');
    const grant=req.session.twitchOauthGrant;
    delete req.session.twitchOauthState;
    delete req.session.twitchOauthGrant;
    if(!grant)return res.status(400).send('Twitch authorization session expired. Reopen the dashboard.');
    await twitch.exchangeCode(req.query.code,grant);
    res.redirect('/?twitch=connected');
    void bottleneckCollective.delegate(10).catch(()=>console.warn('Twitch metadata capability probe unavailable'));
  } catch (error) {
    next(error);
  }
});

const ribbonWordPressRoutes=require('./ribbon-wordpress-routes').createRibbonWordPressRoutes({store});
app.get('/auth/ribbon/wordpress', ribbonWordPressRoutes.start);
app.get('/oauth/ribbon/wordpress/callback', ribbonWordPressRoutes.callback);
app.get('/api/ribbon/wordpress/status', ribbonWordPressRoutes.status);

app.get('/auth/tiktok', admin, (req, res, next) => {
  try {
    const state = crypto.randomBytes(24).toString('hex');
    req.session.tiktokOauthState = state;
    res.redirect(tiktok.authorizationUrl(state));
  } catch (error) { next(error); }
});

app.get('/oauth/tiktok/callback', async (req, res, next) => {
  try {
    if (!req.query.state || req.query.state !== req.session.tiktokOauthState) {
      return res.status(400).send('Invalid TikTok OAuth state. Return to the dashboard and try again.');
    }
    if (!req.query.code) return res.status(400).send('TikTok did not return an authorization code.');
    await tiktok.exchangeCode(req.query.code);
    delete req.session.tiktokOauthState;
    res.redirect('/?tiktok=connected');
  } catch (error) { next(error); }
});

app.get('/api/drafts', admin, async (_req, res, next) => {
  try {
    bottleneckCollective.delegate(9);
    res.json(await store.listDrafts());
  } catch (error) {
    next(error);
  }
});

app.get('/api/youtube/playlists', admin, async (_req, res, next) => {
  try { res.json(await youtube.listOwnedPlaylists()); }
  catch (error) { next(error); }
});

app.post('/api/youtube/playlists', admin, async (req, res, next) => {
  try {
    const playlist = await youtube.createPlaylist(req.body || {});
    playlistAuto.invalidatePlaylists();
    await store.resetSeoPlaylistResults();
    seo.schedule(true);
    res.status(201).json(playlist);
  } catch (error) { next(error); }
});

app.post('/api/youtube/playlists/:playlistId/items', admin, async (req, res, next) => {
  try {
    const videoId = String(req.body?.videoId || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
      return res.status(400).json({ error: 'A valid 11-character YouTube video ID is required' });
    }
    const playlists = await youtube.listOwnedPlaylists();
    const playlist = playlists.find((item) => item.id === req.params.playlistId);
    if (!playlist) return res.status(404).json({ error: 'Choose a playlist owned by the connected YouTube channel' });
    const [channel, video] = await Promise.all([youtube.ownedChannel(), youtube.getVideo(videoId)]);
    if (!video?.snippet?.channelId) return res.status(404).json({ error: 'YouTube video not found' });
    if (video.snippet.channelId !== channel.id) {
      return res.status(403).json({ error: 'Only videos from the connected channel can be added' });
    }
    if (!canAddVideoToPlaylist(video.status?.privacyStatus, playlist.privacyStatus)) {
      return res.status(409).json({ error: 'Private and unlisted videos can only be added to a private playlist' });
    }
    const result = await youtube.addVideoToPlaylist({ playlistId: playlist.id, videoId });
    res.json({ success: true, alreadyAdded: result.alreadyAdded, itemId: result.itemId,
      playlist: { id: playlist.id, title: playlist.title, privacyStatus: playlist.privacyStatus } });
  } catch (error) { next(error); }
});

app.get('/api/shorts/eligible', async (_req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    bottleneckCollective.delegate(9);
    const drafts = await store.listDrafts();
    res.json(drafts.filter((draft) => draft.sourceType === 'twitch_highlight_short'
      && draft.youtubePrivacyStatus === 'public' && draft.tiktokEligible
      && draft.youtubeViews > TIKTOK_VIEW_THRESHOLD).map((draft) => ({
      title: draft.title,
      youtubeUrl: `https://youtu.be/${draft.youtubeVideoId}`,
      views: draft.youtubeViews,
      eligibleAt: draft.tiktokEligibleAt
    })));
  } catch (error) { next(error); }
});

app.get('/api/drafts/:id/youtube-views', admin, async (req, res, next) => {
  try {
    const updated = await shortViews.refreshOne(req.params.id);
    if (!updated) return res.status(404).json({ error: 'Stream Short not found' });
    res.json({ views: updated.youtubeViews, privacyStatus: updated.youtubePrivacyStatus,
      eligible: updated.tiktokEligible, checkedAt: updated.youtubeViewsCheckedAt });
  } catch (error) { next(error); }
});

app.post('/api/drafts/:id/tiktok-auto', admin, async (req, res, next) => {
  try {
    const draft = await store.getDraft(req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    if (draft.sourceType !== 'twitch_highlight_short' || !draft.youtubeVideoId) {
      return res.status(409).json({ error: 'Only completed stream Shorts can be sent to TikTok' });
    }
    if (draft.tiktokPublishId || draft.tiktokAttemptedAt) {
      return res.status(409).json({ error: 'TikTok delivery was already attempted for this Short' });
    }
    if (req.body?.consent !== true && req.body?.consent !== false) {
      return res.status(400).json({ error: 'Explicit consent is required for this Short' });
    }
    if (req.body.consent) {
      const status = await tiktok.connectionStatus();
      if (!status.connected) return res.status(409).json({ error: status.error || 'Connect TikTok first' });
    }
    const updated = await store.updateDraft(draft.id, {
      tiktokAutoSendConsent: req.body.consent,
      tiktokAutoSendAt: req.body.consent ? new Date().toISOString() : null
    });
    if (req.body.consent) {
      // Consent remains saved if YouTube is temporarily unavailable; the hourly check will retry.
      try { await shortViews.refreshOne(draft.id); }
      catch (error) { console.error(`Short view check ${draft.id} failed:`, error.message); }
    }
    res.json({ consent: updated.tiktokAutoSendConsent });
  } catch (error) { next(error); }
});

app.post('/api/drafts/:id/tiktok-inbox', admin, async (req, res, next) => {
  try {
    const draft = await store.getDraft(req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    if (draft.sourceType !== 'twitch_highlight_short' || !draft.youtubeVideoId) {
      return res.status(409).json({ error: 'Only completed stream Shorts can be sent to TikTok' });
    }
    if (req.body?.consent !== true) {
      return res.status(400).json({ error: 'Review the Short and explicitly consent to this TikTok upload' });
    }
    if (draft.tiktokPublishId && draft.tiktokStatus !== 'failed') {
      return res.status(409).json({ error: 'This Short was already sent to TikTok' });
    }
    if (tiktokJobs.has(draft.id) || draft.tiktokStatus === 'preparing' &&
        Date.now() - Date.parse(draft.tiktokQueuedAt || 0) < 15 * 60 * 1000) {
      return res.status(409).json({ error: 'TikTok delivery is already in progress' });
    }
    const checked = await shortViews.refreshOne(draft.id);
    if (!checked?.tiktokEligible) {
      return res.status(409).json({ error: 'This public YouTube Short must exceed 2,000 views before TikTok delivery' });
    }
    if (!await queueTikTokShort(checked)) {
      return res.status(409).json({ error: 'Connect TikTok or wait for the current delivery to finish' });
    }
    res.status(202).json({ accepted: true, tiktokStatus: 'preparing' });
  } catch (error) { next(error); }
});

app.get('/api/drafts/:id/tiktok-status', admin, async (req, res, next) => {
  try {
    const draft = await store.getDraft(req.params.id);    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    if (!draft.tiktokPublishId) {
      return res.json({ status: draft.tiktokStatus || 'not_sent', error: draft.tiktokError || null });
    }
    const result = await tiktok.fetchStatus(draft.tiktokPublishId);
    const statuses = { SEND_TO_USER_INBOX: 'ready_in_tiktok_inbox', PUBLISH_COMPLETE: 'published', FAILED: 'failed' };
    const status = statuses[result.status] || 'processing_download';
    await store.updateDraft(draft.id, { tiktokStatus: status, tiktokError: result.reason });
    if (status !== 'processing_download') unlinkQuietly(tiktokMediaPath(draft.id));
    res.json({ status, error: result.reason });
  } catch (error) { next(error); }
});

app.post('/api/drafts', agentOrAdmin, upload.single('video'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'A video file is required' });
    if (req.body.audioLanguage !== undefined && String(req.body.audioLanguage).trim()) {
      unlinkQuietly(req.file.path);
      return res.status(422).json({ error: 'YouTube Data API cannot set original spoken-audio language. Upload without audioLanguage, then verify or correct it in YouTube Studio.' });
    }
    const title = String(req.body.title || '').trim();
    if (!title || title.length > 100) {
      unlinkQuietly(req.file.path);
      return res.status(400).json({ error: 'Title must contain 1–100 characters' });
    }
    const tags = String(req.body.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 30);
    let markers = [];
    if (req.body.markers) {
      try { markers = JSON.parse(req.body.markers); }
      catch { unlinkQuietly(req.file.path); return res.status(400).json({ error: 'markers must be a JSON array' }); }
    }
    let context;
    try {
      context = normalizeContext({ topic: req.body.topic, primaryKeyword: req.body.primaryKeyword,
        takeaways: req.body.takeaways, audience: req.body.audience, videoType: req.body.videoType,
        markers }, null);
    } catch (error) {
      unlinkQuietly(req.file.path);
      return res.status(400).json({ error: error.message });
    }
    const uploaded = await youtube.uploadPrivate({
      filePath: req.file.path,
      title,
      description: String(req.body.description || ''),
      tags,
      madeForKids: req.body.madeForKids === 'true'
    });
    const playlistAssignment = await autoAssignPlaylist({
      id: uploaded.id, privacyStatus: 'private', title,
      description: String(req.body.description || ''), tags, context
    });
    fs.unlink(req.file.path, () => {});
    const draft = await store.addDraft({
      id: crypto.randomUUID(),
      youtubeVideoId: uploaded.id,
      title,
      playlistAssignment,
      status: 'awaiting_owner_approval',
      createdAt: new Date().toISOString()
    });
    await seo.registerUpload(uploaded.id, { title, description: String(req.body.description || ''),
      tags, context, playlistAssignment })
      .catch((error) => console.error('Upload SEO registration failed:', error.message));
    res.status(201).json(draft);
  } catch (error) {
    if (req.file) fs.unlink(req.file.path, () => {});
    next(error);
  }
});

app.post('/api/twitch/vod-clips', admin, async (req, res, next) => {
  try {
    const vodId = cleanText(req.body?.vodId, 40);
    if (!/^\d+$/.test(vodId)) return res.status(400).json({ error: 'vodId must be a Twitch VOD number' });
    const twitchStatus = await twitch.connectionStatus();
    if (!twitchStatus.connected) {
      return res.status(409).json({ error: twitchStatus.error || 'Connect Twitch in the Amaana dashboard first' });
    }
    const result = await twitchHighlightDiscovery.scanVod(vodId);
    if (result.status === 'visual_gameplay_screening_disabled') {
      return res.json({ accepted: false, retryScheduled: true,
        message: 'Gameplay screening needs a configured vision provider (Gemini, OpenAI, OpenAI-compatible such as Groq, Anthropic, or a reachable Ollama server). Set ENABLE_GAMEPLAY_SCREENING=false only to turn it off.' });
    }
    const communityClipsQueued = Number(result.communityClipsQueued) || 0;
    if (['no_gameplay_candidates', 'insufficient_gameplay_duration',
      'insufficient_quality_gameplay'].includes(result.status)) {
      const available = Math.max(0, Number(result.availableGameplaySeconds) || 0);
      const reason = result.status === 'no_gameplay_candidates'
        ? 'No Twitch clips with a game category are available for this VOD yet.'
        : result.status === 'insufficient_quality_gameplay'
          ? 'The available clips did not meet the gameplay-quality threshold for a 12-minute highlight.'
          : `Only ${Math.floor(available / 60)}m ${Math.floor(available % 60)}s of non-overlapping game-category footage is available; a 12-minute highlight needs 12m.`;
      const queuedNotice = communityClipsQueued
        ? ` Queued ${communityClipsQueued} Twitch clip${communityClipsQueued === 1 ? '' : 's'} for gameplay screening; passing clips become private YouTube drafts for your review.`
        : '';
      return res.status(communityClipsQueued ? 202 : 200).json({
        accepted: communityClipsQueued > 0,
        status: result.status,
        retryScheduled: true,
        communityClipsQueued,
        message: reason + queuedNotice + ' Amaana will rescan for more clips.'
      });
    }
    const batch = result.batch;
    res.status(202).json({
      accepted: true,
      status: result.status,
      communityClipsQueued,
      highlightVideo: batch ? { id: batch.id, status: batch.status, title: batch.title } : null,
      targetHighlightDurationSeconds: Number(batch?.targetHighlightDurationSeconds) || null,
      shortsPlanned: Array.isArray(batch?.shortCandidateIndexes) ? batch.shortCandidateIndexes.length
        : (Array.isArray(batch?.highlights) ? batch.highlights.length : 0),
      discoverySource: 'twitch_clips_api',
      message: batch
        ? 'The VOD highlight is queued for processing. Any passing clip uploads will remain private for your review.'
        : `VOD scan status: ${result.status}. Any passing clip uploads remain private for your review.`
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/drafts/:id/exclude-test-vod', admin, async (req, res, next) => {
  try {
    const updated = await store.excludeTestVodGroup(req.params.id, 'non_gameplay_test_stream');
    res.json({ excludedCount: updated.length, youtubeVisibilityChanged: false });
  } catch (error) {
    next(error);
  }
});

app.post('/api/drafts/:id/retry', admin, async (req, res, next) => {
  try {
    const draft = await store.getDraft(req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    if (singleClipUploadUncertain(draft) || draft.sourceType==='twitch_vod' && draft.youtubeVideoId) {
      return res.status(409).json({error:'Existing or uncertain YouTube upload must be reconciled before retry'});
    }
    const retryable = ['clip_failed', 'clip_partial', 'clip_retry_wait'].includes(draft.status) ||
      draft.sourceType === 'twitch_highlight_batch' && Boolean(draft.error);
    if (!['twitch_vod', 'twitch_highlight_batch'].includes(draft.sourceType) || !retryable) {
      return res.status(409).json({ error: 'Only failed Twitch clip jobs can be retried' });
    }
    const updated = await store.updateDraft(draft.id, {
      status: 'clip_queued', productionState: 'queued', productionFailures: [],
      clipAttemptCount: 0, nextClipAttemptAt: null, error: null
    });
    if (draft.sourceType === 'twitch_highlight_batch') enqueueHighlightBatch(draft.id);
    else enqueueClipProcessing(draft.id);
    res.json(updated);
  } catch (error) {
    next(error);
  }
});

app.post('/api/drafts/:id/approve', admin, async (req, res, next) => {
  try {
    const draft = await store.getDraft(req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    if (draft.status !== 'awaiting_owner_approval') return res.status(409).json({ error: 'Draft was already handled' });
    if (draft.sourceType === 'twitch_vod' &&
        ['twitch_live_capture', 'twitch_auto_marker'].includes(draft.discoverySource) &&
        !hasVerifiedLiveGameplayClip(draft)) {
      return res.status(409).json({ error: 'This live clip did not pass gameplay verification and cannot be published.' });
    }
    if (draft.sourceType === 'twitch_highlight_batch' && !hasVerifiedGameplayHighlight(draft)) {
      return res.status(409).json({ error: 'This highlight has not passed gameplay verification and cannot be published. Keep it private and create a new verified edit.' });
    }
    if (draft.sourceType === 'twitch_highlight_short') {
      const parent = await store.getDraft(draft.parentId);
      if (!parent || !hasVerifiedGameplayHighlight(parent)) {
        return res.status(409).json({ error: 'This Short does not belong to a verified gameplay highlight and cannot be published. Keep it private.' });
      }
    }
    const result = await publishApprovedDraft({
      draft, publishAt: req.body.publishAt || null, store, youtube
    });
    let updated = result.draft;
    const playlistAssignment = req.body.publishAt
      ? draft.playlistAssignment
      : await autoAssignPublishedPlaylist(draft.youtubeVideoId, draft);
    if (!req.body.publishAt && playlistAssignment &&
        !['daily_limit', 'disabled', 'ineligible'].includes(playlistAssignment.state) &&
        typeof store.markSeoPlaylistResult === 'function') {
      await store.markSeoPlaylistResult(draft.youtubeVideoId, playlistAssignment);
    }
    const withPlaylist = await store.updateDraft(draft.id, { playlistAssignment });
    if (withPlaylist) updated = withPlaylist;
    res.json({ draft: updated, youtube: result.youtube });
  } catch (error) {
    next(error);
  }
});

app.get('/api/drafts/:id/status', admin, async (req, res, next) => {
  try {
    const draft = await store.getDraft(req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    res.json(await youtube.getVideo(draft.youtubeVideoId));
  } catch (error) {
    next(error);
  }
});

app.use((error, req, res, _next) => {
  const normalized = normalizeHttpError(error, req.requestId);
  console.error('Amaana request error', JSON.stringify({ ...normalized.log,
    method: req.method, path: req.path }));
  res.status(normalized.status).json(normalized.body);
});

store.init()
  .then(async () => {
    const sessionStore = await createSessionStore({ pool: store.pool, redisUrl: process.env.REDIS_URL });
    const sessionOptions={
      store: sessionStore,
      secret: process.env.SESSION_SECRET,
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', maxAge: 30 * 60 * 1000 }
    };
    sessionMiddleware=session(sessionOptions);
    collectiveSessionPolicy={httpOnly:sessionOptions.cookie.httpOnly===true,secure:sessionOptions.cookie.secure===true,
      sameSiteLax:sessionOptions.cookie.sameSite==='lax',maxAgeMs:sessionOptions.cookie.maxAge,
      rolling:sessionOptions.rolling===true,saveUninitialized:sessionOptions.saveUninitialized===true,
      secretConfigured:typeof sessionOptions.secret==='string'&&sessionOptions.secret.length>0};
    void auditCollectivePublicRoot().then(result=>{collectivePublicAudit=result;});
    fs.promises.readdir(uploadDir).then(async (names) => {
      for (const name of names.filter((item) => /^tiktok-[a-f0-9-]{36}\.mp4$/.test(item))) {
        const file = path.join(uploadDir, name);
        const stat = await fs.promises.stat(file).catch(() => null);
        if (stat && Date.now() - stat.mtimeMs > 2 * 60 * 60 * 1000) unlinkQuietly(file);
      }
    }).catch(() => {});
    const port = process.env.PORT || 3000;
    app.listen(port, async () => {
      if (process.env.AMAANA_OWNER_LOCALE_BATCH) void youtube.runOwnerLocaleBatch();
      console.log(`AmaanaYt listening on port ${port}`);
      const shortsRecovery=require('./shorts-recovery').createShortsRecovery({channel:shortsChannel,store});
      const recoverShorts=async()=>{
        const result=await shortsRecovery.run();
        if(['verified','verification_deferred','storage_unavailable'].includes(result.state)){
          console.info(JSON.stringify({event:'amaana_shorts_authorization_recovery',state:result.state}));
        }
      };
      void recoverShorts();
      void sentinel.run();
      void orbit.run();
      void pippin.run();
      setTimeout(()=>void cloudInbox.run(),15000).unref();
      setInterval(()=>{void recoverShorts();void sentinel.run();void orbit.run();void bloom.run();void pippin.run();void cloudInbox.run();void cloudPublication.run();void nativeClips.probe().catch(()=>console.warn('Native readiness check unavailable'));},5*60*1000).unref();

      console.info(JSON.stringify({event:'amaana_ribbon_wordpress_configuration',state:ribbonWordPressRoutes.configuration()}));
      if(ribbonWordPressRoutes.configuration()==='ready'){
        void ribbonWordPressRoutes.verifyStoredAuthorization().then(result=>{
          console.info(JSON.stringify({event:'amaana_ribbon_wordpress_independent_probe',...result}));
        }).catch(()=>console.warn('Ribbon WordPress read-only verification unavailable'));
      }
      if(process.env.AMAANA_RIBBON_INDEPENDENT_PUBLISH==='true'&&process.env.AMAANA_RIBBON_BLUESKY_ENABLED==='true'&&process.env.AMAANA_RIBBON_PUBLIC_FEED_ONLY==='true'){
        let ribbonRunning=false;
        const ribbonCycle=async()=>{
          if(ribbonRunning)return;
          ribbonRunning=true;
          try{
            const result=await require('./ribbon-independent-runner').independentRibbonCycle({store});
            collectiveRibbonReceipt={at:new Date().toISOString(),state:typeof result.state==='string'&&/^[a-z_]{1,60}$/.test(result.state)?result.state:'unknown',
              publicationVerified:result.publicationVerified===true,receiptPersisted:result.receiptPersisted===true};
            console.info(JSON.stringify({event:'amaana_ribbon_independent_cycle',...result}));
          }catch{console.warn('Ribbon independent cycle unavailable');}
          finally{ribbonRunning=false;}
        };
        void ribbonCycle();
        // Hourly receipt recovery and eligibility check; the database enforces twelve-hour spacing between writes.
        setInterval(()=>void ribbonCycle(),60*60*1000).unref();
      }
      if(process.env.AMAANA_RIBBON_BLUESKY_AUTH_PROBE==='true'){
        void require('./ribbon-bluesky-auth-probe').probeRibbonConnection()
          .then(({state})=>console.info(JSON.stringify({event:'amaana_ribbon_bluesky_auth_probe',state})))
          .catch(()=>console.warn('Ribbon authentication probe unavailable'));
      }
      void bottleneckCollective.delegate(4).then(state => { if (state.ready && process.env.AMAANA_NATIVE_BENCHMARK_RUN) return require('./native-owned-benchmark').benchmark({ root: uploadDir, twitch, store, video, binary: require('ffmpeg-static') }); }).catch(() => console.warn('Native Clips readiness or benchmark unavailable'));
      bottleneckCollective.delegate(9);
      bottleneckCollective.delegate(12);
      channelTagWorker.schedule();
      monetization.schedule();
      market.schedule();
      void scheduleDueHighlightRetries();
      void approvedPreviewJob.run();
      void ownerEditReview.run();
      void approvedEvidencePublication.runStartupPreview().then(()=>approvedEvidencePublication.run()).catch(()=>console.warn('Approved evidence preview unavailable'));
      if(process.env.AMAANA_EVIDENCE_EDIT_PLANNER==='true')void require('./evidence-first-edit-planner').report(store).catch(()=>console.warn('Evidence-first edit inventory unavailable'));
      const gameplayVision = video.gameplayVisionStatus();
      console.info(JSON.stringify({
        event: 'gameplay_vision_config',
        enabled: gameplayVision.enabled,
        providers: gameplayVision.configuredProviders,
        unavailableReason: gameplayVision.unavailableReason || null,
        liveScanIntervalMs: DEFAULT_LIVE_SCAN_INTERVAL_MS,
        liveCaptureIntervalMs: DEFAULT_LIVE_CAPTURE_INTERVAL_MS
      }));
      bottleneckCollective.delegate(16);
      bottleneckCollective.delegate(24);
      bottleneckCollective.start();
      console.info(JSON.stringify({event:'amaana_bottleneck_collective_started',roles:42,scheduled:2,triggered:7,subtasks:3,diagnostic:30}));
      void scanTwitchVods();
      void optimizeTwitchStream();
      void bottleneckCollective.delegate(10).catch(()=>console.warn('Twitch metadata capability probe unavailable'));
      try {
        const drafts = await store.listDrafts();
        resumableTwitchClipDrafts(drafts)
          .forEach((draft) => enqueueClipProcessing(draft.id));
        resumableHighlightBatchDrafts(drafts)
          .forEach((draft) => enqueueHighlightBatch(draft.id));
      } catch (error) {
        console.error('Failed to resume Twitch clip jobs:', error.message);
      }
    });
  })
  .catch((error) => {
    console.error('Database initialization failed:', error.message);
    process.exit(1);
  });

