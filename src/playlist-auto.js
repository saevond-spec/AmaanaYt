'use strict';

const { chooseAutoPlaylist } = require('./youtube-playlists');
const { createGta6PlaylistWorker } = require('./gta6-playlist');
const { gamePlaylist, duplicateGamePlaylists, reconcileGameVideo } = require('./game-playlist-policy');
const GAME_POLICY_CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
const { isYouTubeAuthorizationError } = require('./channel-tags');
const { youtubeQuotaDate, nextYoutubeQuotaReset, callYouTubeDataApi, getYouTubeDataApiQuotaBlock, isYouTubeQuotaError } = require('./youtube-quota');

function setting(value, fallback, cap) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? Math.min(number, cap) : fallback;
}

function playlistErrorState(error) {
  const apiError = error?.response?.data?.error || {};
  const reasons = (apiError.errors || []).map((item) => String(item?.reason || '')).join(' ');
  const status = Number(error?.response?.status || error?.status || apiError.code);
  const detail = `${reasons} ${apiError.status || ''} ${apiError.message || ''} ${error?.message || ''}`.toLowerCase();

  if (isYouTubeAuthorizationError(error) ||
      /playlistitemsnotaccessible|playlistforbidden|insufficientpermissions|insufficient.?scope/.test(detail)) {
    return 'authorization_required';
  }
  if (isYouTubeQuotaError(error) || /backenderror|internalerror|serviceunavailable/.test(detail)) {
    return 'retry';
  }
  if (/playlistnotfound|videonotfound/.test(detail)) return 'retry';
  if (/playlistcontainsmaximumnumberofvideos|videoalreadyinanotherseriesplaylist/.test(detail)) {
    return 'manual_review';
  }
  if (status === 400 || status === 404 || status === 409) return 'manual_review';
  if (status === 403) return 'authorization_required';
  return 'retry';
}

function createPlaylistAutoAssigner({ store, youtube, env = process.env, logger = console, now = Date.now }) {
  if (!store || !youtube) throw new TypeError('Store and YouTube clients are required');
  const enabled = env.YOUTUBE_AUTO_PLAYLISTS !== 'false';
  const dailyLimit = setting(env.YOUTUBE_AUTO_PLAYLIST_DAILY_LIMIT, 30, 30);
  const batchSize = setting(env.YOUTUBE_AUTO_PLAYLIST_BATCH_SIZE, 50, 50);
  let playlistsCache = null;
  let playlistsCacheAt = 0;
  let authorizationBlocked = false;
  let gameAssignmentRunning=false;
  const singleGameMode=['ownedChannel','assertTargetChannel','videoMetadata','listPlaylistItemsForVideo','removeVerifiedPlaylistItem'].every(name=>typeof youtube[name]==='function');
  const gta6 = typeof store.listPublicGta6Candidates === 'function' &&
    ['ownedChannel','listOwnedPlaylists','listPlaylistVideoIds','videoMetadata','createPlaylist','addVideoToPlaylist'].every(name => typeof youtube[name] === 'function')
    ? createGta6PlaylistWorker({ store, youtube, dailyLimit, now, quotaDate: youtubeQuotaDate,
        nextQuotaReset: nextYoutubeQuotaReset,
        callApi: operation => callYouTubeDataApi(store, operation, now()),
        invalidatePlaylists: () => { playlistsCache = null; playlistsCacheAt = 0; } }) : null;

  async function getOwnedPlaylists() {
    if (playlistsCache && now() - playlistsCacheAt < 5 * 60 * 1000) return playlistsCache;
    playlistsCache = await callYouTubeDataApi(store, () => youtube.listOwnedPlaylists(), now());
    playlistsCacheAt = now();
    return playlistsCache;
  }

  async function assign(video = {}) {
    if (!enabled) return { state: 'disabled' };
    const videoId = String(video.id || video.videoId || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return { state: 'ineligible', reason: 'invalid_video_id' };
    const privacyStatus = video.privacyStatus || video.status?.privacyStatus || video.source?.privacyStatus;
    if (!['public', 'private', 'unlisted'].includes(privacyStatus)) {
      return { state: 'ineligible', reason: 'unknown_video_privacy' };
    }
    if (authorizationBlocked) return { state: 'authorization_required', reason: 'reconnect_youtube' };

    try {
      if(singleGameMode){
        if(gameAssignmentRunning)return {state:'retry',reason:'game_assignment_in_progress',at:new Date(now()).toISOString()};
        gameAssignmentRunning=true;
        try{
          const bucket=privacyStatus==='public'?'public':'private';
          if(typeof store.playlistAutoBudget==='function'){
            const budget=await store.playlistAutoBudget(bucket,youtubeQuotaDate(now()));
            if(budget?.used>=dailyLimit)return {state:'daily_limit',privacyStatus:bucket,limit:dailyLimit};
          }
          const callApi=operation=>callYouTubeDataApi(store,operation,now());
          const channel=await callApi(()=>youtube.ownedChannel());
          if(channel?.id!==GAME_POLICY_CHANNEL)return {state:'manual_review',reason:'game_policy_channel_mismatch'};
          await callApi(()=>youtube.assertTargetChannel(channel.id));
          const playlists=await getOwnedPlaylists();
          if(!Array.isArray(playlists)||playlists.some(p=>p.channelId!==channel.id))throw Error('Owned playlist evidence incomplete');
          const result=await reconcileGameVideo({videoId,playlists,channelId:channel.id,youtube,callApi,allowCreate:false,
            invalidatePlaylists:()=>{playlistsCache=null;playlistsCacheAt=0;},
            reserve:async b=>(await store.reservePlaylistAutoSlot(b,dailyLimit,youtubeQuotaDate(now())))?.allowed===true});
          return result.state==='retry'?{...result,at:new Date(now()).toISOString()}:result;
        }finally{gameAssignmentRunning=false;}
      }
      const playlists = await getOwnedPlaylists();
      const selected = chooseAutoPlaylist({ ...video, id: videoId, privacyStatus }, playlists);
      const playlist = selected.playlist;
      if (!playlist) {
        return { state: selected.state, reason: selected.reason, needsReview: true };
      }

      const quotaBucket = playlist.privacyStatus === 'public' ? 'public' : 'private';
      const slot = await store.reservePlaylistAutoSlot(quotaBucket, dailyLimit, youtubeQuotaDate(now()));
      if (!slot?.allowed) return { state: 'daily_limit', privacyStatus: quotaBucket, limit: dailyLimit };

      const result = await callYouTubeDataApi(store,
        () => youtube.addVideoToPlaylist({ playlistId: playlist.id, videoId }), now());
      return {
        state: result.alreadyAdded ? 'already_added' : 'added',
        playlistId: playlist.id,
        playlistTitle: playlist.title,
        privacyStatus: playlist.privacyStatus,
        score: selected.score
      };
    } catch (error) {
      const state = playlistErrorState(error);
      const quotaBlock = error?.youtubeDataApiQuotaBlock || null;
      if (state === 'authorization_required') {
        authorizationBlocked = true;
        playlistsCache = null;
        playlistsCacheAt = 0;
      } else if (Number(error?.response?.status || error?.status || error?.response?.data?.error?.code) === 404) {
        playlistsCache = null;
        playlistsCacheAt = 0;
      }
      logger.warn?.('Automatic playlist assignment failed for ' + videoId + ': ' + error.message);
      return {
        state,
        reason: String(error.message || 'YouTube request failed').slice(0, 300),
        ...(state === 'retry' ? { at: new Date(now()).toISOString() } : {}),
        ...(quotaBlock ? { quotaBlockedUntil: new Date(quotaBlock.blockedUntil).toISOString() } : {})
      };
    }
  }

  async function auditCatalogCoverage() {
    if (typeof youtube.ownedChannel !== 'function' || typeof youtube.uploadsPage !== 'function' ||
        typeof youtube.listPlaylistVideoIds !== 'function') {
      throw new Error('YouTube playlist coverage audit is unavailable');
    }
    const [channel, syncState] = await Promise.all([
      callYouTubeDataApi(store, () => youtube.ownedChannel(), now()),
      typeof store.getSeoSyncState === 'function' ? store.getSeoSyncState() : Promise.resolve({})
    ]);
    if (syncState.channelId && syncState.channelId !== channel.id) {
      throw new Error('YouTube channel changed; playlist coverage audit stopped to avoid mixing channels');
    }
    if (!channel.uploads) throw new Error('The connected YouTube account has no uploads playlist');

    const catalogIds = new Set();
    const seenTokens = new Set();
    let pageToken = null;
    let catalogPages = 0;
    do {
      const page = await callYouTubeDataApi(store, () => youtube.uploadsPage(channel.uploads, pageToken), now());
      catalogPages += 1;
      for (const videoId of page.ids || []) {
        if (/^[A-Za-z0-9_-]{11}$/.test(videoId)) catalogIds.add(videoId);
      }
      const nextPageToken = page.nextPageToken || null;
      if (nextPageToken && seenTokens.has(nextPageToken)) {
        throw new Error('YouTube uploads pagination repeated a page token');
      }
      if (nextPageToken) seenTokens.add(nextPageToken);
      pageToken = nextPageToken;
    } while (pageToken);

    const playlists = await getOwnedPlaylists();
    const playlistVideoIds = new Set();
    const publicPlaylistVideoIds = new Set();
    const playlistSummaries = [];
    const failedPlaylists = [];
    let membershipCount = 0;
    const gameMemberships=new Map();
    const inventoryCounts=new Map();
    for (const playlist of playlists) {
      try {
        const ids = await callYouTubeDataApi(store, () => youtube.listPlaylistVideoIds(playlist.id,{preserveDuplicates:singleGameMode&&channel.id===GAME_POLICY_CHANNEL&&playlist.channelId===channel.id&&Boolean(gamePlaylist(playlist.title))}), now());
        const videoIds = Array.isArray(ids) ? ids : [];
        if(!Array.isArray(ids))throw Error('Playlist membership inventory incomplete');
        inventoryCounts.set(playlist.id,videoIds.length);
        membershipCount += videoIds.length;
        for (const videoId of videoIds) {
          playlistVideoIds.add(videoId);
          if (playlist.privacyStatus === 'public') publicPlaylistVideoIds.add(videoId);
          if(singleGameMode&&channel.id===GAME_POLICY_CHANNEL&&playlist.channelId===channel.id&&gamePlaylist(playlist.title)&&catalogIds.has(videoId)){
            const list=gameMemberships.get(videoId)||[];
            list.push({id:playlist.id,general:gamePlaylist(playlist.title).general});gameMemberships.set(videoId,list);
          }
        }
        playlistSummaries.push({
          title: playlist.title,
          privacyStatus: playlist.privacyStatus,
          videoCount: videoIds.length,
          catalogVideoCount: videoIds.filter((videoId) => catalogIds.has(videoId)).length
        });
      } catch (error) {
        failedPlaylists.push({
          title: playlist.title,
          error: String(error.message || 'Playlist could not be read').slice(0, 200)
        });
        if (error?.youtubeDataApiQuotaBlock) break;
      }
    }
    const missingVideoIds = [...catalogIds].filter((videoId) => !playlistVideoIds.has(videoId));
    const coveredCount = catalogIds.size - missingVideoIds.length;
    const gameReviewVideoIds=[...gameMemberships].filter(([,entries])=>entries.length>1||entries.some(e=>!e.general)||syncState.playlistCoverageAudit?.gamePolicyVersion!==3||syncState.playlistCoverageAudit?.organizationVersion!==1).map(([id])=>id);
    const gameDuplicateCount=[...gameMemberships.values()].filter(entries=>entries.length>1).length;
    const duplicateContainers=singleGameMode&&channel.id===GAME_POLICY_CHANNEL?duplicateGamePlaylists(playlists,channel.id):[];
    const emptyDuplicateContainers=duplicateContainers.filter(p=>inventoryCounts.get(p.playlistId)===0);
    const publicCoverageCount = [...catalogIds].filter((videoId) => publicPlaylistVideoIds.has(videoId)).length;
    return {
      channelId: channel.id,
      channelTitle: channel.title || '',
      checkedAt: new Date(now()).toISOString(),
      catalogPages,
      catalogCount: catalogIds.size,
      playlistCount: playlists.length,
      membershipCount,
      coveredCount,
      publicCoverageCount,
      missingCount: missingVideoIds.length,
      missingVideoIds,
      gamePolicyVersion:singleGameMode&&channel.id===GAME_POLICY_CHANNEL?3:0,
      gameDuplicateCount,gameReviewVideoIds,organizationVersion:singleGameMode&&channel.id===GAME_POLICY_CHANNEL?1:0,
      duplicatePlaylistCount:duplicateContainers.length,emptyDuplicateContainers,
      playlists: playlistSummaries,
      failedPlaylists,
      complete: failedPlaylists.length === 0,
      catalogScanComplete: syncState.completed === true
    };
  }

  async function reconcilePlaylistCoverage() {
    const report = await auditCatalogCoverage();
    let requeuedCount = 0;
    // Existing playlist organization takes precedence over unassigned uploads.
    const reviewIds=[...new Set([...report.gameReviewVideoIds,...report.missingVideoIds])];
    if (report.complete && report.catalogScanComplete && reviewIds.length &&
        typeof store.requeueSeoPlaylistResults === 'function') {
      requeuedCount = await store.requeueSeoPlaylistResults(reviewIds.slice(0,5000),report.channelId,report.gameReviewVideoIds);
    }
    if(report.complete&&report.catalogScanComplete&&report.gamePolicyVersion===3&&reviewIds.length&&typeof store.requeueRecognizedGamePlaylistResults==='function'){
      requeuedCount+=await store.requeueRecognizedGamePlaylistResults(reviewIds.slice(0,5000),report.channelId,3);
    }
    const retired=[],retirementHolds={};
    // Only the explicit target-channel game policy may retire empty duplicates.
    // Never retire a container until the complete owned inventory is available.
    if(enabled&&report.complete&&report.catalogScanComplete&&report.channelId===GAME_POLICY_CHANNEL&&
       !gameAssignmentRunning&&typeof youtube.retireEmptyGamePlaylist==='function'&&typeof store.reservePlaylistAutoSlot==='function'){
      gameAssignmentRunning=true;
      try{
        for(const p of report.emptyDuplicateContainers.slice(0,3)){
          const slot=await store.reservePlaylistAutoSlot(p.privacyStatus,dailyLimit,youtubeQuotaDate(now()));
          if(!slot?.allowed)break;
          const outcome=await callYouTubeDataApi(store,()=>youtube.retireEmptyGamePlaylist({...p,channelId:report.channelId}),now());
          if(outcome.state==='retired'){retired.push(p.playlistId);playlistsCache=null;playlistsCacheAt=0;}
          else{const reason=outcome.reason||'unverified';retirementHolds[reason]=(retirementHolds[reason]||0)+1;}
        }
      }finally{gameAssignmentRunning=false;}
    }
    if(report.duplicatePlaylistCount)logger.info?.(JSON.stringify({event:'amaana_grove_duplicate_containers',found:report.duplicatePlaylistCount,empty:report.emptyDuplicateContainers.length,retired:retired.length,holds:retirementHolds}));
    return { ...report, requeuedCount,retiredPlaylistCount:retired.length,retirementHolds };
  }

  async function assignCatalogBacklog() {
    const quotaBlock = await getYouTubeDataApiQuotaBlock(store, now());
    if (quotaBlock) return { attempted: 0, assigned: 0,
      quotaBlockedUntil: new Date(quotaBlock.blockedUntil).toISOString() };
    if (!enabled || typeof store.listSeoNeedsPlaylist !== 'function' ||
        typeof store.markSeoPlaylistResult !== 'function') return { attempted: 0, assigned: 0 };
    if (authorizationBlocked) return { attempted: 0, assigned: 0, blocked: 'authorization_required' };

    // Give explicitly identified GTA 6 uploads first access to the shared public quota.
    if (gta6 && !singleGameMode) {
      try {
        const report = await gta6.run();
        if (!report.skipped) logger.info?.('GTA 6 playlist reconciliation: ' + JSON.stringify(report));
      } catch (error) {
        const state = playlistErrorState(error);
        if (state === 'authorization_required') {
          authorizationBlocked = true;
          playlistsCache = null;
          playlistsCacheAt = 0;
        }
        logger.warn?.('GTA 6 playlist reconciliation deferred: ' + state);
        if (authorizationBlocked || error.youtubeDataApiQuotaBlock) return {
          attempted: 0, assigned: 0, blocked: authorizationBlocked ? 'authorization_required' : 'quota'
        };
      }
    }

    // Separate the public and non-public queues so a long run of public videos cannot
    // monopolize every batch. Hidden videos are still routed only to private playlists.
    const boundedBatch=singleGameMode?Math.min(batchSize,4):batchSize;
    const publicLimit = Math.ceil(boundedBatch / 2);
    const nonPublicLimit = boundedBatch - publicLimit;
    const selectCandidates=(limit,group)=>singleGameMode&&typeof store.listRecognizedGamePlaylistCandidates==='function'
      ?store.listRecognizedGamePlaylistCandidates(limit,group,GAME_POLICY_CHANNEL)
      :store.listSeoNeedsPlaylist(limit,group);
    const [publicCandidates, nonPublicCandidates] = await Promise.all([
      selectCandidates(publicLimit,'public'),
      nonPublicLimit?selectCandidates(nonPublicLimit,'nonpublic'):Promise.resolve([])
    ]);
    const candidates = [];
    const pairCount = Math.max(publicCandidates?.length || 0, nonPublicCandidates?.length || 0);
    for (let index = 0; index < pairCount; index += 1) {
      if (publicCandidates?.[index]) candidates.push(publicCandidates[index]);
      if (nonPublicCandidates?.[index]) candidates.push(nonPublicCandidates[index]);
    }

    let attempted = 0;
    let assigned = 0;
    const outcomes={},retryReasons={};
    let added=0,alreadyPresent=0,verifiedRemovals=0;
    const knownReasons=new Set(['game_assignment_in_progress','canonical_creation_unverified','destination_membership_unverified','destination_changed','removal_unverified','canonical_membership_not_unique','video_identity_unverified','no_confident_game_identity','no_confident_general_game_playlist','game_policy_channel_mismatch']);
    for (const candidate of candidates) {
      const result = await assign({
        ...(candidate.source || {}),
        id: candidate.videoId,
        context: candidate.context || {},
        package: candidate.package || null
      });
      if(singleGameMode){const key=['added','already_added','daily_limit','no_match','manual_review','retry','authorization_required','ineligible','disabled'].includes(result.state)?result.state:'other';outcomes[key]=(outcomes[key]||0)+1;}
      if(singleGameMode){
        if(result.state==='retry'){
          const reason=result.quotaBlockedUntil?'quota_hold':knownReasons.has(result.reason)?result.reason:'provider_or_unclassified';
          retryReasons[reason]=(retryReasons[reason]||0)+1;
        }
        if(result.state==='added'&&result.gameMembershipVerified===true)added++;
        if(result.state==='already_added'&&result.gameMembershipVerified===true)alreadyPresent++;
        if(Number.isSafeInteger(result.removed)&&result.removed>0)verifiedRemovals+=result.removed;
      }
      if (result.state === 'daily_limit') continue;
      attempted += 1;
      if (['added', 'already_added'].includes(result.state)) assigned += 1;
      await store.markSeoPlaylistResult(candidate.videoId,singleGameMode?{...result,gamePolicyVersion:3}:result);
      if (result.state === 'authorization_required' || result.quotaBlockedUntil) break;
    }
    if(singleGameMode)logger.info?.(JSON.stringify({event:'amaana_grove_assignment_outcomes',attempted,assigned,selected:candidates.length,outcomes,added,alreadyPresent,verifiedRemovals,retryReasons}));
    return { attempted, assigned };
  }

  return {
    enabled, dailyLimit, singleGameMode, assign, assignCatalogBacklog, auditCatalogCoverage, reconcilePlaylistCoverage,
    assignPublicBacklog: assignCatalogBacklog,
    invalidatePlaylists: () => { playlistsCache = null; playlistsCacheAt = 0; },
    resumeAfterYouTubeReconnect: () => {
      authorizationBlocked = false;
      playlistsCache = null;
      playlistsCacheAt = 0;
    }
  };
}

module.exports = { createPlaylistAutoAssigner, youtubeQuotaDate };
