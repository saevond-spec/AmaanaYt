const fs = require('fs');
const { google } = require('googleapis');
const store = require('./store');
const { createYouTubePlaylistClient } = require('./youtube-playlists');
const { ensureCreatorTag, buildCreatorTagUpdate } = require('./channel-tags');
const { mergeYouTubeOAuthTokens } = require('./youtube-oauth');
const { summarizeYoutubeSearchPerformance, hasYoutubeAnalyticsReadScopes, youtubeSearchReportQueries } = require('./youtube-search-performance');
const { youtubeVideoQualityQueries } = require('./youtube-video-quality');
const { normalizeJapaneseChannelLocalization } = require('./channel-localization');
const { normalizeJapaneseVideoLocalization } = require('./japanese-translation');
const { buildPublishStatus } = require('./youtube-publication');

const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.force-ssl',
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/yt-analytics.readonly'
];

async function canApprove() {
  const tokens = await store.getTokens();
  return Boolean(tokens?.scope?.split(/\s+/).includes('https://www.googleapis.com/auth/youtube.force-ssl'));
}

async function hasAnalyticsReadAccess() {
  return hasYoutubeAnalyticsReadScopes(await store.getTokens());
}

async function oauthClient() {
  const redirectUri = new URL('/oauth2/callback', process.env.BASE_URL).toString();
  const client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    redirectUri
  );
  const tokens = await store.getTokens();
  if (tokens) client.setCredentials(tokens);
  client.on('tokens', (fresh) => {
    store.getTokens()
      .then((current) => store.saveTokens({ ...(current || {}), ...fresh }))
      .catch((error) => console.error('Failed to persist refreshed YouTube token:', error.message));
  });
  return client;
}

async function isConnected() {
  const tokens = await store.getTokens();
  return Boolean(tokens?.refresh_token || tokens?.access_token);
}

async function authorizationUrl(state,monetary=false) {
  const client = await oauthClient();
  return client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: true,
    scope: monetary===true?[...SCOPES,require('./monetary-evidence').SCOPE]:SCOPES,
    state
  });
}

async function exchangeCode(code,monetary=false) {
  // Do not attach the primary token persistence listener until the new grant is verified.
  const client = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID,process.env.GOOGLE_CLIENT_SECRET,new URL('/oauth2/callback',process.env.BASE_URL).toString());
  const { tokens } = await client.getToken(code);
  client.setCredentials(tokens);
  const identity = await require('./youtube-quota').instrumentYouTubeDataApi(google.youtube({version:'v3',auth:client}),store,{priority:true}).channels.list({part:['id'],mine:true,fields:'items(id)'});
  if(identity.data.items?.length!==1 || identity.data.items[0].id!=='UC8C-RJ78JgAYHcNzptz2r7w') throw Object.assign(new Error('Select the main Saevond channel. Use Connect Shorts Channel for the second channel.'),{status:409});
  const requested=monetary===true?[...SCOPES,require('./monetary-evidence').SCOPE]:SCOPES;
  // Never replace the working grant with a partial expanded grant, or reuse
  // an old refresh token that may lack the new explicitly authorized scope.
  if(monetary===true&&(!tokens.refresh_token||typeof tokens.scope!=='string'||!requested.every(scope=>tokens.scope.split(/\s+/).includes(scope))))throw Object.assign(Error('Monetary authorization incomplete; existing connection preserved'),{status:403});
  const savedTokens = mergeYouTubeOAuthTokens(await store.getTokens(), tokens, requested);
  await store.saveTokens(savedTokens);
  return savedTokens;
}

async function service() {
  const client = await oauthClient();
  if (!client.credentials?.refresh_token && !client.credentials?.access_token) {
    throw new Error('YouTube is not connected');
  }
  return require('./youtube-quota').instrumentYouTubeDataApi(google.youtube({ version: 'v3', auth: client }),store);
}

const playlistClient = createYouTubePlaylistClient(service);

async function uploadPrivate({ filePath, title, description, tags, madeForKids = false, expectedChannelId }) {
  const youtube = await service();
  if(expectedChannelId!==undefined){
    if(expectedChannelId!=='UC8C-RJ78JgAYHcNzptz2r7w')throw Error('Invalid upload destination');
    const check=await youtube.channels.list({part:['id'],mine:true,fields:'items(id)'});
    if(check.data?.items?.length!==1||check.data.items[0].id!==expectedChannelId)throw Error('Upload destination not verified');
  }
  const response = await youtube.videos.insert({
    part: ['snippet', 'status'],
    requestBody: {
      snippet: { title, description, tags: ensureCreatorTag(tags || [], { trimOverflow: true }), categoryId: '20', defaultLanguage: 'en' },
      status: { privacyStatus: 'private', selfDeclaredMadeForKids: Boolean(madeForKids) }
    },
    media: { body: fs.createReadStream(filePath) }
  });
  return response.data;
}

async function publish(videoId, publishAt, expectedChannelId) {
  if (!await canApprove()) throw new Error('Reconnect YouTube in the owner dashboard to grant video approval permission');
  const current = await getVideo(videoId);
  if (!current) {
    const error = new Error('YouTube video was not found');
    error.status = 404;
    throw error;
  }
  const channelId = String(current.snippet?.channelId || '');
  if (!channelId) {
    const error = new Error('YouTube video has no verifiable channel owner');
    error.status = 403;
    throw error;
  }
  if(expectedChannelId!==undefined&&(expectedChannelId!=='UC8C-RJ78JgAYHcNzptz2r7w'||channelId!==expectedChannelId||current.id!==videoId))throw Error('Publication identity mismatch');
  await assertTargetChannel(channelId);
  const status = buildPublishStatus({
    videoId, current, targetChannelId: channelId, publishAt
  });
  const youtube = await service();
  if(expectedChannelId!==undefined){
    const check=await youtube.channels.list({part:['id'],mine:true,fields:'items(id)'});
    if(check.data?.items?.length!==1||check.data.items[0].id!==expectedChannelId)throw Error('Publication destination not verified');
  }
  try {
    const response = await youtube.videos.update({
      part: ['status'],
      requestBody: { id: videoId, status }
    }, { headers: { 'If-Match': current.etag } });
    return response.data;
  } catch (error) {
    if (Number(error.status || error.code) === 412) {
      error.status = 409;
      error.message = 'Video settings changed before publication; refresh and retry';
    }
    throw error;
  }
}

async function setThumbnail(videoId, filePath) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(String(videoId || ''))) {
    throw new Error('A valid YouTube video ID is required to set its thumbnail');
  }
  const youtube = await service();
  const response = await youtube.thumbnails.set({
    videoId,
    media: { mimeType: 'image/jpeg', body: fs.createReadStream(filePath) }
  });
  return response.data;
}

async function getVideo(videoId) {
  const youtube = await service();
  const response = await youtube.videos.list({
    part: ['snippet', 'status', 'processingDetails', 'contentDetails'],
    id: [videoId]
  });
  return response.data.items?.[0] || null;
}

// Independent visibility readback: do not request owner-only processingDetails.
async function getVideoVisibility(videoId) {
  if(typeof videoId!=='string'||!/^[A-Za-z0-9_-]{11}$/.test(videoId))throw Error('Invalid visibility readback ID');
  const youtube=await service();
  const response=await youtube.videos.list({part:['snippet','status'],id:[videoId],
    fields:'items(id,snippet(channelId,publishedAt),status(privacyStatus))'});
  if(!Array.isArray(response.data?.items)||response.data.items.length>1)throw Error('Unexpected visibility response');
  return response.data.items[0]||null;
}

async function updateVideoSeo(videoId, video, edit) {
  if (!video.etag) {
    const error = new Error('YouTube did not return a video version; refresh before saving');
    error.status = 409;
    throw error;
  }
  const youtube = await service();
  // A snippet update replaces its mutable fields; keep the category and language.
  const snippet = {
    title: edit.title, description: edit.description, tags: edit.tags,
    categoryId: video.snippet.categoryId
  };
  if (video.snippet.defaultLanguage) snippet.defaultLanguage = video.snippet.defaultLanguage;
  if (video.snippet.defaultAudioLanguage) snippet.defaultAudioLanguage = video.snippet.defaultAudioLanguage;
  const response = await youtube.videos.update({
    part: ['snippet'], requestBody: { id: videoId, snippet }
  }, { headers: { 'If-Match': video.etag } });
  return response.data;
}

async function updateJapaneseVideoLocalization(expected, edit, catalogSource) {
  const videoId = String(expected?.id || '').trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    const error = new Error('A valid 11-character YouTube video ID is required');
    error.status = 400;
    throw error;
  }
  const youtube = await service();
  const [videoResponse, channelResponse] = await Promise.all([
    youtube.videos.list({
      part: ['snippet', 'localizations'], id: [videoId],
      fields: 'items(id,etag,snippet(title,description,tags,categoryId,defaultLanguage,defaultAudioLanguage,channelId),localizations)'
    }),
    youtube.channels.list({
      part: ['snippet', 'brandingSettings'], mine: true,
      fields: 'items(id,snippet(defaultLanguage),brandingSettings(channel(defaultLanguage)))'
    })
  ]);
  const current = videoResponse.data.items?.[0];
  if (!current?.id) {
    const error = new Error('YouTube video was not found');
    error.status = 404;
    throw error;
  }
  const channel = channelResponse.data.items?.[0];
  if (!channel?.id || current.snippet?.channelId !== channel.id) {
    const error = new Error('Only videos owned by the connected YouTube channel can be localized');
    error.status = 403;
    throw error;
  }
  if (!require('./japanese-write-guard').canLocalize(expected, current, catalogSource)) {
    const error = new Error('Video settings changed; refresh before saving the Japanese localization');
    error.jaReason = Object.hasOwn(current.localizations || {}, 'ja') ? 'already_localized' : 'source_or_version_changed';
    error.status = 409;
    throw error;
  }
  const localization = normalizeJapaneseVideoLocalization(edit, {
    title: current.snippet?.title || '',
    description: current.snippet?.description || ''
  });
  const localizations = { ...(current.localizations || {}), ja: localization };
  // A snippet update replaces writable snippet fields, so send their existing values unchanged.
  const snippet = {
    title: current.snippet?.title || '',
    description: current.snippet?.description || '',
    tags: Array.isArray(current.snippet?.tags) ? current.snippet.tags : [],
    defaultLanguage: current.snippet?.defaultLanguage ||
      channel.brandingSettings?.channel?.defaultLanguage || channel.snippet?.defaultLanguage || 'en'
  };
  if (current.snippet?.categoryId) snippet.categoryId = current.snippet.categoryId;
  if (current.snippet?.defaultAudioLanguage) snippet.defaultAudioLanguage = current.snippet.defaultAudioLanguage;
  try {
    await youtube.videos.update({
      part: ['snippet', 'localizations'],
      requestBody: { id: videoId, snippet, localizations }
    }, { headers: { 'If-Match': current.etag } });
  } catch (error) {
    if (Number(error.status || error.code) === 412) {
      error.status = 409;
      error.message = 'Video settings changed while saving; refresh before trying again';
    }
    throw error;
  }
  return { id: videoId, language: 'ja', localization, defaultLanguage: snippet.defaultLanguage };
}

async function updateVideoTags(video, channelId) {
  const update = buildCreatorTagUpdate(video, channelId);
  if (!update.changed) return { state: 'already_tagged', tags: update.tags };
  const youtube = await service();
  const response = await youtube.videos.update({
    part: ['snippet'], requestBody: update.requestBody
  }, { headers: { 'If-Match': update.etag } });
  return { state: 'updated', tags: update.tags, video: response.data };
}

async function channelSeo() {
  const youtube = await service();
  const response = await youtube.channels.list({
    part: ['snippet', 'brandingSettings', 'contentDetails', 'localizations'], mine: true
  });
  const channel = response.data.items?.[0];
  if (!channel?.id) throw new Error('The connected YouTube account has no channel');
  return {
    id: channel.id, etag: channel.etag, title: channel.snippet?.title || '',
    description: channel.brandingSettings?.channel?.description ?? channel.snippet?.description ?? '',
    keywords: channel.brandingSettings?.channel?.keywords || '',
    defaultLanguage: channel.brandingSettings?.channel?.defaultLanguage || channel.snippet?.defaultLanguage || '',
    localizations: channel.localizations || {},
    uploads: channel.contentDetails?.relatedPlaylists?.uploads || null,
    brandingChannel: channel.brandingSettings?.channel || {}
  };
}

const handleVerifier=require('./channel-handle-verifier').createHandleVerifier({
 resolve:async handle=>{
  const youtube=await service();
  const response=await youtube.channels.list({part:['snippet'],forHandle:handle,fields:'items(id)'});
  return response.data.items;
 }
});
async function assertTargetChannel(channelId) {
  // This is a public handle-to-ID check, not proof of the OAuth account.
  // All existing live ownership, ETag and write authorization checks remain.
  await handleVerifier.verify(channelId,process.env.YOUTUBE_CHANNEL_HANDLE||'@saevond');
}

async function updateChannelSeo(expected, edit) {
  const current = await channelSeo();
  if (current.id !== expected.id || current.description !== expected.description ||
      current.keywords !== expected.keywords) {
    const error = new Error('Channel settings changed; refresh before saving');
    error.status = 409;
    throw error;
  }
  if (!current.etag) {
    const error = new Error('YouTube did not return a channel version; refresh before saving');
    error.status = 409;
    throw error;
  }
  const allowed = ['title', 'description', 'keywords', 'trackingAnalyticsAccountId',
    'unsubscribedTrailer', 'defaultLanguage', 'country'];
  const channel = Object.fromEntries(allowed.filter((name) => current.brandingChannel[name] !== undefined)
    .map((name) => [name, current.brandingChannel[name]]));
  channel.title = current.title;
  channel.description = edit.description;
  channel.keywords = edit.keywords;
  const youtube = await service();
  await youtube.channels.update({
    part: ['brandingSettings'],
    requestBody: { id: current.id, brandingSettings: { channel } }
  }, { headers: { 'If-Match': current.etag } });
  return { id: current.id, title: current.title, ...edit };
}

async function updateJapaneseChannelLocalization(expected, edit, catalogSource) {
  const localization = normalizeJapaneseChannelLocalization(edit);
  const current = await channelSeo();
  if (!require('./japanese-write-guard').canLocalize(expected, current, catalogSource)) {
    const error = new Error('Channel settings changed; refresh before saving the Japanese localization');
    error.jaReason = Object.hasOwn(current.localizations || {}, 'ja') ? 'already_localized' : 'source_or_version_changed';
    error.status = 409;
    throw error;
  }

  const localizations = {
    ...current.localizations,
    ja: { title: localization.title, description: localization.description }
  };
  const requestBody = { id: current.id, localizations };
  const part = ['localizations'];
  if (!current.defaultLanguage) {
    // YouTube requires a default language before it accepts channel localizations.
    // The existing English copy stays unchanged and remains the source language.
    const allowed = ['title', 'description', 'keywords', 'trackingAnalyticsAccountId',
      'unsubscribedTrailer', 'country'];
    const channel = Object.fromEntries(allowed.filter((name) => current.brandingChannel[name] !== undefined)
      .map((name) => [name, current.brandingChannel[name]]));
    channel.title = current.title;
    channel.description = current.description;
    channel.keywords = current.keywords;
    channel.defaultLanguage = 'en';
    requestBody.brandingSettings = { channel };
    part.unshift('brandingSettings');
  }

  const youtube = await service();
  try {
    await youtube.channels.update({ part, requestBody }, { headers: { 'If-Match': current.etag } });
  } catch (error) {
    if (Number(error.status || error.code) === 412) {
      error.status = 409;
      error.message = 'Channel settings changed while saving; refresh before trying again';
    }
    throw error;
  }
  return {
    id: current.id,
    title: current.title,
    language: 'ja',
    localization,
    defaultLanguage: current.defaultLanguage || 'en'
  };
}

async function ownedChannel() {
  const youtube = await service();
  const response = await youtube.channels.list({ part: ['snippet', 'contentDetails', 'brandingSettings','statistics'], mine: true,
    fields: 'items(id,snippet(title,defaultLanguage),brandingSettings(channel(defaultLanguage)),contentDetails(relatedPlaylists(uploads)),statistics(viewCount,subscriberCount,hiddenSubscriberCount,videoCount))' });
  const channel = response.data.items?.[0];
  if (!channel?.id || !channel.contentDetails?.relatedPlaylists?.uploads) {
    throw new Error('The connected YouTube account has no uploads playlist');
  }
  return { id: channel.id, title: channel.snippet?.title, uploads: channel.contentDetails.relatedPlaylists.uploads,
    defaultLanguage: channel.brandingSettings?.channel?.defaultLanguage || channel.snippet?.defaultLanguage || null, ...(channel.statistics?{statistics:channel.statistics}:{}) };
}

async function uploadsPage(playlistId, pageToken, readClient = null) {
  const youtube = readClient || await service();
  const response = await youtube.playlistItems.list({
    part: ['contentDetails'], playlistId, maxResults: 50,
    ...(pageToken ? { pageToken } : {}),
    fields: 'nextPageToken,pageInfo(totalResults),items(contentDetails(videoId))'
  });
  return { ids: (response.data.items || []).map((item) => item.contentDetails?.videoId).filter(Boolean),
    nextPageToken: response.data.nextPageToken || null,
    totalResults: Number(response.data.pageInfo?.totalResults) || 0 };
}

// Narrow metadata projection for monetization routing. Do not infer ad status
// from a videos.list response or infer Shorts from duration.
// One read-only compatibility probe for the legacy SDK field. The current
// public REST contract does not list it; never use this as a write capability.
async function probeRegularVideoMonetization(id) {
  if(typeof id!=='string'||!/^[A-Za-z0-9_-]{11}$/.test(id))throw Error('Invalid capability probe ID');
  const youtube=await service();
  const response=await youtube.videos.list({part:['snippet','status','monetizationDetails'],id:[id],
    fields:'items(id,snippet(channelId),status(privacyStatus),monetizationDetails)'});
  return {httpStatus:response.status,items:response.data.items||[]};
}
async function monetizationVideoMetadata(ids) {
  if(!Array.isArray(ids)||ids.length>50||ids.some(id=>typeof id!=='string'||!/^[A-Za-z0-9_-]{11}$/.test(id)))throw Error('Invalid monetization metadata batch');
  if(!ids.length)return [];
  const youtube=await service();
  const response=await youtube.videos.list({part:['snippet','status','liveStreamingDetails','statistics'],id:ids,
    fields:'items(id,snippet(channelId,title,liveBroadcastContent),status(privacyStatus),liveStreamingDetails(actualStartTime,actualEndTime,scheduledStartTime),statistics(viewCount))'});
  return response.data.items||[];
}
async function readAccessibilityCaptionText(captionId,targetLanguage=null){
  if(typeof captionId!=='string'||!captionId.trim()||captionId.length>1024||targetLanguage!==null&&!['en','ja','es','fr','de','pt','hi','ko','ar','id'].includes(targetLanguage))throw Error('Invalid caption translation request');
  const youtube=await service();
  const response=await youtube.captions.download({id:captionId,tfmt:'srt',...(targetLanguage?{tlang:targetLanguage}:{})},{responseType:'arraybuffer'});
  const data=response.data;
  if(typeof data!=='string'&&!Buffer.isBuffer(data)&&!(data instanceof ArrayBuffer)&&!ArrayBuffer.isView(data))throw Error('Unexpected caption response');
  const bytes=typeof data==='string'?Buffer.from(data):ArrayBuffer.isView(data)?Buffer.from(data.buffer,data.byteOffset,data.byteLength):Buffer.from(data);
  if(!bytes.length||bytes.length>256*1024)throw Error('Caption response exceeds bounded size or is empty');
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
}

async function listAccessibilityCaptionTracks(videoId){
  if(!/^[A-Za-z0-9_-]{11}$/.test(videoId||''))throw Error('Invalid caption video identity');
  const youtube=await service();
  const result=await youtube.captions.list({part:['id','snippet'],videoId,
    fields:'items(id,snippet(videoId,language,trackKind,isDraft,status,audioTrackType,isCC))'});
  if(!Array.isArray(result.data?.items))throw Error('Caption inventory unavailable');
  return result.data.items;
}

async function videoMetadata(ids, readClient = null) {
  if (!Array.isArray(ids) || ids.length > 50) throw new Error('Request metadata for up to 50 videos');
  if (!ids.length) return [];
  const youtube = readClient || await service();
  const response = await youtube.videos.list({ part: ['snippet', 'status', 'contentDetails', 'statistics', 'localizations'], id: ids,
    fields: 'items(id,etag,snippet(title,description,tags,publishedAt,channelId,categoryId,defaultLanguage,defaultAudioLanguage),status(privacyStatus),contentDetails(duration,caption),statistics(viewCount),localizations)' });
  return (response.data.items || []).map(item=>({...item,amaanaLocalizationObserved:true}));
}

const ownedCatalogLookup=require('./owned-catalog-lookup').createOwnedCatalogLookup();
async function ownedCatalogReader(){
 const auth=await oauthClient();
 const youtube=require('./youtube-quota').instrumentYouTubeDataApi(google.youtube({version:'v3',auth}),store);
 const channel=await ownedCatalogLookup(auth.credentials,async()=>{
  const result=await youtube.channels.list({part:['contentDetails'],mine:true,fields:'items(id,contentDetails(relatedPlaylists(uploads)))'});
  return result.data.items;
 });
 return {channel,youtube};
}
function assertCatalogItems(channel,items){
 if(!Array.isArray(items)||items.some(item=>item?.snippet?.channelId!==channel.id))throw Error('Catalog video ownership mismatch');
 return items;
}

async function ownedVideosPage(offset = 0, pageSize = 10) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000 ||
      !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50) {
    const error = new Error('Request a valid channel video page of up to 50 videos');
    error.status = 400;
    throw error;
  }
  const {channel,youtube}=await ownedCatalogReader();
  const ids = [];
  const seenTokens = new Set();
  let pageToken = null;
  let total = 0;
  do {
    const page = await uploadsPage(channel.uploads, pageToken,youtube);
    ids.push(...page.ids);
    total = page.totalResults || ids.length;
    const nextPageToken = page.nextPageToken;
    if (ids.length >= offset + pageSize || !nextPageToken) break;
    if (seenTokens.has(nextPageToken)) throw new Error('YouTube uploads pagination repeated a page token');
    seenTokens.add(nextPageToken);
    pageToken = nextPageToken;
  } while (true);
  const selectedIds = ids.slice(offset, offset + pageSize);
  const items = assertCatalogItems(channel,await videoMetadata(selectedIds,youtube));
  return { channelId: channel.id, offset, pageSize, total, items };
}

async function ownedVideosCursorPage(pageToken = null) {
  const {channel,youtube}=await ownedCatalogReader();
  const page = await uploadsPage(channel.uploads, pageToken,youtube);
  const items = assertCatalogItems(channel,await videoMetadata(page.ids,youtube));
  return { channelId: channel.id, items, nextPageToken: page.nextPageToken, total: page.totalResults };
}

async function getVideoViews(videoIds) {
  if (!Array.isArray(videoIds) || !videoIds.length || videoIds.length > 50) {
    throw new Error('Request views for 1–50 YouTube videos at a time');
  }
  const youtube = await service();
  const response = await youtube.videos.list({
    part: ['statistics', 'status'],
    id: videoIds,
    fields: 'items(id,statistics(viewCount),status(privacyStatus))'
  });
  return response.data.items || [];
}

async function bloomReachReport(claimCreate){
  if(!await hasAnalyticsReadAccess())return {state:'analytics_authorization_required',reportingApiCalls:0};
  const auth=await oauthClient();
  const client=google.youtubereporting({version:'v1',auth});
  const {collectReach}=require('./bloom-reach-report');
  return collectReach({client,claimCreate,download:async(url,max)=>{
    const response=await auth.request({url,method:'GET',responseType:'stream',timeout:15000,retry:false,maxRedirects:0});
    const stream=response.data,chunks=[];let size=0;
    try{
      for await(const chunk of stream){
        size+=chunk.length;if(size>max)throw Error('Reach report exceeds bound');
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks).toString('utf8');
    }finally{stream.destroy?.();}
  }});
}

async function monetaryEvidenceReport(now){
 const {hasMonetaryScope,monetaryQuery,parseMonetaryReport}=require('./monetary-evidence');
 if(!hasMonetaryScope(await store.getTokens()))return {state:'monetary_authorization_required',analyticsApiCalls:0};
 const query=monetaryQuery(now);
 const auth=await oauthClient();
 const analytics=google.youtubeAnalytics({version:'v2',auth});
 try{
  const response=await analytics.reports.query(query,{timeout:15000,retry:false});
  return {...(parseMonetaryReport(response.data,query)||{state:'report_invalid'}),analyticsApiCalls:1};
 }catch(error){
  const code=Number(error?.response?.status||error?.code);
  return {state:code===401||code===403?'monetary_access_denied':code===429?'analytics_rate_limited':'analytics_unavailable',analyticsApiCalls:1};
 }
}

async function bloomAudienceReport(now,videoId){
  if(!await hasAnalyticsReadAccess())return {state:'analytics_authorization_required',analyticsApiCalls:0};
  const {audienceQuery,parseAudienceReport}=require('./bloom-audience-report');
  const query=audienceQuery(now);
  const auth=await oauthClient();
  const analytics=google.youtubeAnalytics({version:'v2',auth});
  try{
    const response=await analytics.reports.query(query,{timeout:15000,retry:false});
    const report={...(parseAudienceReport(response.data,query)||{state:'report_empty_or_invalid',startDate:query.startDate,endDate:query.endDate}),analyticsApiCalls:1};
    if(report.state!=='reported'||!(/^[A-Za-z0-9_-]{11}$/).test(videoId||''))return report;
    // Share the existing once-per-day admission; at most one extra Analytics request, never a Data API request.
    const {retentionQuery,parseRetentionReport}=require('./bloom-audience-report');
    const rq=retentionQuery(now,videoId);
    try{
      report.analyticsApiCalls++;
      const rr=await analytics.reports.query(rq,{timeout:15000,retry:false});
      report.retentionCurve=parseRetentionReport(rr.data,rq)||{state:'report_empty_or_invalid',videoId};
    }catch(error){
      const code=Number(error?.response?.status||error?.code);
      report.retentionCurve={state:code===401||code===403?'analytics_access_denied':code===429?'analytics_rate_limited':'analytics_unavailable',videoId};
    }
    return report;
  }catch(error){
    const code=Number(error?.response?.status||error?.code);
    return {state:code===401||code===403?'analytics_access_denied':code===429?'analytics_rate_limited':'analytics_unavailable',analyticsApiCalls:1};
  }
}

async function orbitTrafficReport(startDate,endDate,channelId='UC8C-RJ78JgAYHcNzptz2r7w'){
  if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w')throw Error('Invalid Orbit channel scope');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(startDate)||!/^\d{4}-\d{2}-\d{2}$/.test(endDate)||startDate>endDate)throw Error('Invalid Orbit dates');
  if(!await hasAnalyticsReadAccess())throw Error('Analytics authorization required');
  const auth=await oauthClient();
  const analytics=google.youtubeAnalytics({version:'v2',auth});
  const response=await analytics.reports.query({ids:'channel==UC8C-RJ78JgAYHcNzptz2r7w',startDate,endDate,metrics:'views',dimensions:'insightTrafficSourceType'});
  return response.data?.rows||[];
}

// Read-only channel playback report, with ownership enforced by Analytics.
async function orbitPlaybackReport(startDate,endDate,channelId){
  if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w')throw Error('Invalid Orbit channel scope');
  const valid=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&
    Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
  if(!valid(startDate)||!valid(endDate)||startDate>endDate||
    Date.parse(endDate)-Date.parse(startDate)>90*86400000)throw Error('Invalid Orbit dates');
  if(!await hasAnalyticsReadAccess())throw Error('Analytics authorization required');
  const auth=await oauthClient();
  const analytics=google.youtubeAnalytics({version:'v2',auth});
  const response=await analytics.reports.query({ids:'channel==UC8C-RJ78JgAYHcNzptz2r7w',startDate,endDate,
    dimensions:'creatorContentType',metrics:'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage'});
  return response.data?.rows||[];
}

async function googleSearchTraffic(videoId, startDate, endDate) {
  const queries = youtubeSearchReportQueries(videoId, startDate, endDate);
  if (!await hasAnalyticsReadAccess()) {
    const error = new Error('Reconnect YouTube to grant read-only Analytics access');
    error.status = 403;
    throw error;
  }
  const auth = await oauthClient();
  const analytics = google.youtubeAnalytics({ version: 'v2', auth });
  const [traffic, details] = await Promise.all(queries.map((query) => analytics.reports.query(query)));
  return summarizeYoutubeSearchPerformance(traffic.data?.rows || [], details.data?.rows || []);
}

async function videoQualityReports(videoId, startDate, endDate) {
  const queries = youtubeVideoQualityQueries(videoId, startDate, endDate);
  if (!await hasAnalyticsReadAccess()) {
    const error = new Error('Reconnect YouTube to grant read-only Analytics access');
    error.status = 403;
    throw error;
  }
  const auth = await oauthClient();
  const analytics = google.youtubeAnalytics({ version: 'v2', auth });
  const [summary, retention, engagement] = await Promise.all(queries.map((query) => analytics.reports.query(query)));
  return {
    summaryRows: summary.data?.rows || [],
    retentionRows: retention.data?.rows || [],
    engagementRows: engagement.data?.rows || []
  };
}

async function listOwnedBroadcasts() {
  const youtube = await service();
  const broadcasts = [];
  for (const broadcastStatus of ['active', 'upcoming']) {
    let pageToken;
    do {
      const response = await youtube.liveBroadcasts.list({
        part: ['snippet', 'status', 'contentDetails', 'monetizationDetails'],
        broadcastStatus, broadcastType: 'all', maxResults: 50,
        ...(pageToken ? { pageToken } : {})
      });
      broadcasts.push(...(response.data.items || []));
      pageToken = response.data.nextPageToken || null;
    } while (pageToken);
  }
  return broadcasts;
}

// Completed broadcasts are discovered separately to bound quota and avoid
// changing the already working active/upcoming broadcast route.
async function completedBroadcastPage(pageToken = null) {
  const youtube = await service();
  const response = await youtube.liveBroadcasts.list({
    part: ['snippet','status','monetizationDetails'], broadcastStatus:'completed',
    broadcastType:'all', maxResults:50, ...(pageToken ? {pageToken}: {})
  });
  return {items:response.data.items || [],nextPageToken:response.data.nextPageToken || null};
}

// Direct owned broadcast lookup complements chronological archive pagination.
async function getBroadcastMonetizationBatch(ids) {
  if(!Array.isArray(ids)||ids.length<1||ids.length>50||
     ids.some(id=>typeof id!=='string'||! /^[A-Za-z0-9_-]{11}$/.test(id)))throw Error('Invalid broadcast ID batch');
  const youtube=await service();
  const response=await youtube.liveBroadcasts.list({
    part:['snippet','status','monetizationDetails'],id:[...new Set(ids)],maxResults:50
  });
  return response.data.items||[];
}
async function getBroadcastMonetization(id) {
  if(!/^[A-Za-z0-9_-]{11}$/.test(String(id||'')))throw Error('Invalid broadcast ID');
  const youtube=await service();
  const response=await youtube.liveBroadcasts.list({
    part:['snippet','status','monetizationDetails'],id:[id]
  });
  return (response.data.items||[]).find(b=>b.id===id)||null;
}

function archivedMonetizationRequest(broadcast, channelId) {
  if(channelId!=='UC8C-RJ78JgAYHcNzptz2r7w' || broadcast?.snippet?.channelId!==channelId ||
    !/^[A-Za-z0-9_-]{11}$/.test(String(broadcast?.id||'')) || !broadcast.etag ||
    broadcast.status?.privacyStatus!=='public'||broadcast.status?.lifeCycleStatus!=='complete'||
    broadcast.monetizationDetails?.eligibleForAdsMonetization!==true||
    broadcast.monetizationDetails?.adsMonetizationStatus!=='off')throw Error('Archived broadcast is not verified eligible and off');
  const prior=broadcast.monetizationDetails.cuepointSchedule;
  if(prior?.pauseAdsUntil)throw Error('Archived broadcast has a pause schedule requiring review');
  if(prior&&typeof prior.enabled!=='boolean')throw Error('Unknown existing cuepoint schedule');
  const cuepointSchedule={enabled:prior?.enabled===true};
  if(cuepointSchedule.enabled){
    if(prior.ytOptimizedCuepointConfig!=null)cuepointSchedule.ytOptimizedCuepointConfig=prior.ytOptimizedCuepointConfig;
    if(prior.creatorCuepointConfig!=null)cuepointSchedule.creatorCuepointConfig=prior.creatorCuepointConfig;
  }
  return {id:broadcast.id,monetizationDetails:{adsMonetizationStatus:'on',cuepointSchedule}};
}
async function enableArchivedBroadcastAds(broadcast,channelId) {
  const requestBody=archivedMonetizationRequest(broadcast,channelId);
  const youtube=await service();
  // Only monetizationDetails is writable here. Never resend completed event
  // scheduling, privacy or stream configuration.
  await youtube.liveBroadcasts.update({part:['monetizationDetails'],requestBody},
    {headers:{'If-Match':broadcast.etag}});
  // A successful HTTP write is not sufficient evidence; caller rereads by ID.
}

const RECENT_GAME_VIDEO_WINDOW_DAYS = 7;
const RECENT_GAME_VIDEO_SEARCH_ORDERS = Object.freeze(['date', 'viewCount']);
const RECENT_GAME_VIDEO_RESULTS_PER_ORDER = 25;

function buildRecentGameVideoSearchQueries(game, { now = Date.now() } = {}) {
  const gameName = String(game || '').trim();
  const timestamp = now instanceof Date ? now.getTime() : Number(now);
  if (!gameName || !Number.isFinite(timestamp)) {
    throw new Error('A game name and valid market research date are required');
  }
  const cutoff = new Date(timestamp - RECENT_GAME_VIDEO_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  if (!Number.isFinite(cutoff.getTime())) throw new Error('A valid market research date is required');
  const publishedAfter = cutoff.toISOString();
  return RECENT_GAME_VIDEO_SEARCH_ORDERS.map((order) => ({
    part: ['snippet'], type: 'video', q: `${gameName} gameplay`, order,
    publishedAfter, maxResults: RECENT_GAME_VIDEO_RESULTS_PER_ORDER
  }));
}

function uniqueRecentGameVideoIds(searchResponses) {
  const ids = new Set();
  for (const response of Array.isArray(searchResponses) ? searchResponses : []) {
    for (const item of response?.data?.items || []) {
      const id = item?.id?.videoId;
      if (typeof id === 'string' && id) ids.add(id);
    }
  }
  return [...ids];
}

async function recentGameVideos(game, { now = Date.now() } = {}) {
  const youtube = await service();
  // A newest-first sample represents currently uploaded work; a view-count sample
  // adds strong recent performers. Their deduplicated union avoids relying on the
  // high-view tail alone, which would bias the estimated market median upward.
  const queries = buildRecentGameVideoSearchQueries(game, { now });
  const responses = await Promise.all(queries.map((query) => youtube.search.list(query)));
  const ids = uniqueRecentGameVideoIds(responses);
  if (!ids.length) return [];
  const details = await youtube.videos.list({
    part: ['snippet', 'statistics', 'status', 'contentDetails'], id: ids,
    fields: 'items(id,snippet(title,publishedAt,channelId),statistics(viewCount),status(privacyStatus),contentDetails(duration))'
  });
  const dayMs = 24 * 60 * 60 * 1000;
  function parseDurationSeconds(value) {
    const match = String(value || '').match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/);
    if (!match) return null;
    return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
  }
  return (details.data.items || []).filter((item) => {
    const publishedAtMs = Date.parse(item.snippet?.publishedAt || '');
    const viewCount = Number(item.statistics?.viewCount);
    return item.status?.privacyStatus === 'public' && Number.isFinite(publishedAtMs) &&
      publishedAtMs <= now && Number.isSafeInteger(viewCount) && viewCount >= 0 &&
      Number.isFinite(parseDurationSeconds(item.contentDetails?.duration)) &&
      parseDurationSeconds(item.contentDetails.duration) > 0;
  }).map((item) => {
    const publishedAtMs = Date.parse(item.snippet.publishedAt);
    const viewCount = Number(item.statistics.viewCount);
    const ageDays = Math.max(1, (now - publishedAtMs) / dayMs);
    return { id: item.id, title: String(item.snippet.title || '').slice(0, 150),
      channelId: item.snippet.channelId, publishedAt: item.snippet.publishedAt,
      durationSeconds: parseDurationSeconds(item.contentDetails.duration),
      viewCount, estimatedViewsPerDay: Math.round(viewCount / ageDays) };
  }).sort((left, right) => right.estimatedViewsPerDay - left.estimatedViewsPerDay ||
    right.viewCount - left.viewCount);
}

async function enablePublicBroadcastAds(broadcast) {
  if (!broadcast?.etag || broadcast.status?.privacyStatus !== 'public' ||
      broadcast.monetizationDetails?.eligibleForAdsMonetization !== true ||
      !['created', 'ready', 'testing', 'live'].includes(broadcast.status?.lifeCycleStatus) ||
      !broadcast.snippet?.title || !broadcast.snippet?.scheduledStartTime ||
      !broadcast.snippet?.categoryId ||
      typeof broadcast.contentDetails?.monitorStream?.enableMonitorStream !== 'boolean' ||
      !Number.isSafeInteger(broadcast.contentDetails?.monitorStream?.broadcastStreamDelayMs)) {
    throw new Error('Broadcast is not versioned, eligible, public, active, or has incomplete required metadata');
  }
  if (broadcast.monetizationDetails.adsMonetizationStatus === 'on') return broadcast;
  const youtube = await service();
  const schedule = broadcast.monetizationDetails.cuepointSchedule;
  const monetizationDetails = { adsMonetizationStatus: 'on',
    cuepointSchedule: schedule ? {
      enabled: schedule.enabled === true,
      ...(schedule.enabled === true && schedule.ytOptimizedCuepointConfig != null ?
        { ytOptimizedCuepointConfig: schedule.ytOptimizedCuepointConfig } : {}),
      ...(schedule.enabled === true && schedule.creatorCuepointConfig ?
        { creatorCuepointConfig: schedule.creatorCuepointConfig } : {}),
      ...(schedule.enabled === true && schedule.pauseAdsUntil ?
        { pauseAdsUntil: schedule.pauseAdsUntil } : {})
    } : { enabled: false } };
  const snippet = {
    title: broadcast.snippet.title,
    description: broadcast.snippet.description || '',
    categoryId: broadcast.snippet.categoryId,
    scheduledStartTime: broadcast.snippet.scheduledStartTime
  };
  if (broadcast.snippet.scheduledEndTime) snippet.scheduledEndTime = broadcast.snippet.scheduledEndTime;
  const sourceDetails = broadcast.contentDetails;
  const contentDetails = { monitorStream: {
    enableMonitorStream: sourceDetails.monitorStream.enableMonitorStream,
    broadcastStreamDelayMs: sourceDetails.monitorStream.broadcastStreamDelayMs
  } };
  for (const key of ['enableAutoStart', 'enableAutoStop', 'enableClosedCaptions',
    'enableDvr', 'enableEmbed', 'recordFromStart', 'availabilityConfig']) {
    if (sourceDetails[key] != null) contentDetails[key] = sourceDetails[key];
  }
  const response = await youtube.liveBroadcasts.update({
    part: ['snippet', 'contentDetails', 'monetizationDetails'],
    requestBody: {
      id: broadcast.id,
      snippet,
      contentDetails,
      monetizationDetails
    }
  }, { headers: { 'If-Match': broadcast.etag } });
  if (response.data?.monetizationDetails?.adsMonetizationStatus !== 'on') {
    throw new Error('YouTube did not confirm broadcast ads are on');
  }
  return response.data;
}

module.exports = { isConnected, canApprove, hasAnalyticsReadAccess, authorizationUrl, exchangeCode, uploadPrivate, setThumbnail, publish,
  getVideo, getVideoVisibility, updateVideoSeo, updateJapaneseVideoLocalization, updateVideoTags, channelSeo, updateChannelSeo, updateJapaneseChannelLocalization, assertTargetChannel,
  getVideoViews, monetaryEvidenceReport, bloomAudienceReport, bloomReachReport, orbitTrafficReport, orbitPlaybackReport, googleSearchTraffic, videoQualityReports, ownedChannel, uploadsPage, videoMetadata, listAccessibilityCaptionTracks, readAccessibilityCaptionText, ownedVideosPage, ownedVideosCursorPage,
  listOwnedBroadcasts, enablePublicBroadcastAds, completedBroadcastPage, getBroadcastMonetization, getBroadcastMonetizationBatch, monetizationVideoMetadata, probeRegularVideoMonetization, enableArchivedBroadcastAds, archivedMonetizationRequest, recentGameVideos,
  buildRecentGameVideoSearchQueries, uniqueRecentGameVideoIds,
  listOwnedPlaylists: playlistClient.listOwnedPlaylists,
  listPlaylistVideoIds: playlistClient.listPlaylistVideoIds,
  createPlaylist: playlistClient.createPlaylist,
  updateJapanesePlaylistLocalization: playlistClient.updateJapanesePlaylistLocalization,
  updateBilingualGamePlaylistLocalization: playlistClient.updateBilingualGamePlaylistLocalization,
  addVideoToPlaylist: playlistClient.addVideoToPlaylist,
  listPlaylistItemsForVideo: playlistClient.listPlaylistItemsForVideo,
  removeVerifiedPlaylistItem: playlistClient.removeVerifiedPlaylistItem };

module.exports.runOwnerLocaleBatch = () => require('./owner-locale-batch').run(service);
