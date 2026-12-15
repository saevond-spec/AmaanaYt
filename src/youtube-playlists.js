'use strict';

const { normalizeJapaneseVideoLocalization } = require('./japanese-translation');
const { isGta6Title } = require('./gta6-playlist');

function inputError(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function normalizePlaylistInput(input = {}) {
  const title = String(input.title || '').trim();
  const description = String(input.description || '').trim();
  const privacyStatus = String(input.privacyStatus || 'private').trim().toLowerCase();
  if (!title || title.length > 150) throw inputError('Playlist title must contain 1–150 characters');
  if (description.length > 5000) throw inputError('Playlist description must be at most 5,000 characters');
  if (!['private', 'unlisted', 'public'].includes(privacyStatus)) {
    throw inputError('Playlist privacy must be private, unlisted, or public');
  }
  return { title, description, privacyStatus };
}

function canAddVideoToPlaylist(videoPrivacyStatus, playlistPrivacyStatus) {
  if (videoPrivacyStatus === 'public') return ['private', 'unlisted', 'public'].includes(playlistPrivacyStatus);
  if (['private', 'unlisted'].includes(videoPrivacyStatus)) return playlistPrivacyStatus === 'private';
  return false;
}


const GENERIC_WORDS = new Set([
  'a', 'an', 'and', 'are', 'at', 'best', 'by', 'clip', 'clips', 'content', 'episode',
  'episodes', 'game', 'games', 'gaming', 'gameplay', 'highlight', 'highlights', 'in',
  'live', 'livestream', 'moment', 'moments', 'of', 'official', 'part', 'playthrough',
  'saevond', 'series', 'short', 'shorts', 'stream', 'the', 'video', 'videos'
]);
const FORMAT_WORDS = new Set([
  'clip', 'clips', 'highlight', 'highlights', 'live', 'livestream', 'short', 'shorts',
  'stream', 'tutorial', 'guide', 'review', 'vod', 'walkthrough'
]);

function words(value) {
  return String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) || [];
}

function meaningfulWords(value) {
  return words(value).filter((word) => !GENERIC_WORDS.has(word) && !/^\d+$/.test(word));
}

function metadataFields(video = {}) {
  const source = video.source || video;
  const context = video.context || {};
  const snippet = video.snippet || {};
  const seoPackage = video.package || video.seoPackage || {};
  const tags = [video.tags, source.tags, snippet.tags, seoPackage.tags].flat()
    .filter((value) => typeof value === 'string').join(' ');
  return {
    strong: [
      video.title || snippet.title || source.title || '',
      tags,
      [video.topic, video.primaryKeyword, context.topic, context.primaryKeyword,
        seoPackage.primaryKeyword].filter(Boolean).join(' ')
    ],
    supporting: [
      video.description || snippet.description || source.description || '',
      [context.takeaways, context.audience, context.videoType, video.videoType].filter(Boolean).join(' ')
    ]
  };
}

function chooseAutoPlaylist(video = {}, playlists = []) {
  const videoPrivacy = video.privacyStatus || video.status?.privacyStatus || video.source?.privacyStatus;
  if (!['public', 'private', 'unlisted'].includes(videoPrivacy)) {
    return { state: 'ineligible', playlist: null, reason: 'unknown_video_privacy' };
  }

  const fields = metadataFields(video);
  const explicitGta6 = isGta6Title(fields.strong[0]);
  const strongWords = new Set(fields.strong.flatMap(words));
  const allWords = new Set([...strongWords, ...fields.supporting.flatMap(words)]);
  const candidates = [];
  for (const playlist of playlists) {
    if (!playlist?.id || !canAddVideoToPlaylist(videoPrivacy, playlist.privacyStatus)) continue;
    // A GTA 6 playlist must not receive videos solely because their tags contain GTA.
    if (isGta6Title(playlist.title) && !explicitGta6) continue;
    if (explicitGta6 && /\b(?:gta|grand[\s._-]+theft[\s._-]+auto)[\s._-]*(?:5|v|4|iv|3|iii|online)\b/i.test(playlist.title)) continue;
    const titleIdentity = meaningfulWords(playlist.title);
    const descriptionIdentity = meaningfulWords(playlist.description);
    const identity = titleIdentity.length ? titleIdentity : descriptionIdentity;
    if (!identity.length) continue;

    const isInStrongMetadata = identity.every((word) => strongWords.has(word));
    const isInAnyMetadata = identity.every((word) => allWords.has(word));
    if (!isInAnyMetadata) continue;

    let score = isInStrongMetadata ? 100 : 82;
    if (videoPrivacy === 'public') score += playlist.privacyStatus === 'public' ? 25
      : playlist.privacyStatus === 'unlisted' ? 10 : 0;
    const titleFormats = words(playlist.title).filter((word) => FORMAT_WORDS.has(word));
    if (titleFormats.length) {
      score += titleFormats.every((word) => allWords.has(word)) ? 25 : -25;
    }
    candidates.push({ playlist, score, identity: identity.join(' ') });
  }

  candidates.sort((left, right) => right.score - left.score);
  if (!candidates.length || candidates[0].score < 80) {
    return { state: 'no_match', playlist: null, reason: 'no_confident_metadata_match' };
  }
  if (candidates[1] && candidates[0].score - candidates[1].score < 20) {
    return { state: 'ambiguous', playlist: null, reason: 'multiple_playlists_match_metadata' };
  }
  return { state: 'matched', playlist: candidates[0].playlist, score: candidates[0].score };
}

function createYouTubePlaylistClient(getService) {
  if (typeof getService !== 'function') throw new TypeError('A YouTube service factory is required');

  async function listOwnedPlaylists() {
    const youtube = await getService();
    const playlists = [];
    let pageToken = null;
    for (let page = 0; page < 20; page += 1) {
      const response = await youtube.playlists.list({
        part: ['snippet', 'status', 'localizations'], mine: true, maxResults: 50,
        ...(pageToken ? { pageToken } : {}),
        fields: 'nextPageToken,items(id,etag,snippet(title,description,channelId,defaultLanguage),status(privacyStatus),localizations)'
      });
      for (const item of response.data.items || []) {
        if (!item.id) continue;
        playlists.push({
          id: item.id, etag: item.etag || null, title: String(item.snippet?.title || ''),
          description: String(item.snippet?.description || ''),
          channelId: item.snippet?.channelId || null,
          defaultLanguage: item.snippet?.defaultLanguage || null,
          localizations: item.localizations || {},
          privacyStatus: item.status?.privacyStatus || 'private'
        });
      }
      if (!response.data.nextPageToken) break;
      pageToken = response.data.nextPageToken;
      if(page===19)throw Error('Owned playlist listing incomplete');
    }
    return playlists;
  }

  async function listPlaylistVideoIds(playlistId, {preserveDuplicates=false}={}) {
    const targetPlaylistId = String(playlistId || '').trim();
    if (!targetPlaylistId || targetPlaylistId.length > 255) throw inputError('A valid playlist ID is required');
    const youtube = await getService();
    const videoIds = new Set();
    const occurrences=[];
    const seenTokens = new Set();
    let pageToken = null;
    do {
      const response = await youtube.playlistItems.list({
        part: ['snippet'], playlistId: targetPlaylistId, maxResults: 50,
        ...(pageToken ? { pageToken } : {}),
        fields: 'nextPageToken,items(snippet(resourceId(videoId)))'
      });
      for (const item of response.data.items || []) {
        const videoId = item.snippet?.resourceId?.videoId;
        if (videoId) { videoIds.add(videoId); if(preserveDuplicates)occurrences.push(videoId); }
      }
      const nextPageToken = response.data.nextPageToken || null;
      if (nextPageToken && seenTokens.has(nextPageToken)) {
        throw new Error('YouTube playlist pagination repeated a page token');
      }
      if (nextPageToken) seenTokens.add(nextPageToken);
      pageToken = nextPageToken;
    } while (pageToken);
    return preserveDuplicates?occurrences:[...videoIds];
  }

  async function createPlaylist(input) {
    const playlist = normalizePlaylistInput(input);
    const youtube = await getService();
    const response = await youtube.playlists.insert({
      part: ['snippet', 'status'],
      requestBody: {
        snippet: { title: playlist.title, description: playlist.description },
        status: { privacyStatus: playlist.privacyStatus }
      }
    });
    const item = response.data || {};
    if (!item.id) throw new Error('YouTube did not return the new playlist ID');
    return { id: item.id, title: item.snippet?.title || playlist.title,
      description: item.snippet?.description || playlist.description,
      privacyStatus: item.status?.privacyStatus || playlist.privacyStatus };
  }

  async function updateJapanesePlaylistLocalization(expected, edit) {
    const playlistId = String(expected?.id || '').trim();
    if (!playlistId || playlistId.length > 255) throw inputError('A valid playlist ID is required');
    const youtube = await getService();
    const [playlistResponse, channelResponse] = await Promise.all([
      youtube.playlists.list({
        part: ['snippet', 'localizations'], id: [playlistId],
        fields: 'items(id,etag,snippet(title,description,channelId,defaultLanguage),localizations)'
      }),
      youtube.channels.list({
        part: ['snippet', 'brandingSettings'], mine: true,
        fields: 'items(id,snippet(defaultLanguage),brandingSettings(channel(defaultLanguage)))'
      })
    ]);
    const current = playlistResponse.data.items?.[0];
    if (!current?.id) {
      const error = new Error('YouTube playlist was not found');
      error.status = 404;
      throw error;
    }
    const channel = channelResponse.data.items?.[0];
    if (!channel?.id || current.snippet?.channelId !== channel.id) {
      const error = new Error('Only playlists owned by the connected YouTube channel can be localized');
      error.status = 403;
      throw error;
    }
    if (!expected?.etag || !current.etag || expected.etag !== current.etag) {
      const error = new Error('Playlist settings changed; refresh before saving the Japanese localization');
      error.status = 409;
      throw error;
    }
    const source = { title: current.snippet?.title || '', description: current.snippet?.description || '' };
    const localization = normalizeJapaneseVideoLocalization(edit, source, { titleLimit: 150 });
    const localizations = { ...(current.localizations || {}), ja: localization };
    const snippet = {
      title: source.title,
      description: source.description,
      defaultLanguage: current.snippet?.defaultLanguage ||
        channel.brandingSettings?.channel?.defaultLanguage || channel.snippet?.defaultLanguage || 'en'
    };
    try {
      await youtube.playlists.update({
        part: ['snippet', 'localizations'],
        requestBody: { id: playlistId, snippet, localizations }
      }, { headers: { 'If-Match': current.etag } });
    } catch (error) {
      if (Number(error.status || error.code) === 412) {
        error.status = 409;
        error.message = 'Playlist settings changed while saving; refresh before trying again';
      }
      throw error;
    }
    return { id: playlistId, language: 'ja', localization, defaultLanguage: snippet.defaultLanguage };
  }

  async function addVideoToPlaylist({ playlistId, videoId } = {}) {
    const targetPlaylistId = String(playlistId || '').trim();
    const targetVideoId = String(videoId || '').trim();
    if (!targetPlaylistId || targetPlaylistId.length > 255) throw inputError('A valid playlist ID is required');
    if (!/^[A-Za-z0-9_-]{11}$/.test(targetVideoId)) throw inputError('A valid 11-character YouTube video ID is required');
    const youtube = await getService();
    const existing = await youtube.playlistItems.list({
      part: ['snippet'], playlistId: targetPlaylistId, videoId: targetVideoId, maxResults: 1,
      fields: 'items(id,snippet(resourceId(videoId)))'
    });
    const match = (existing.data.items || []).find((item) => item.snippet?.resourceId?.videoId === targetVideoId);
    if (match) return { alreadyAdded: true, itemId: match.id || null };
    const inserted = await youtube.playlistItems.insert({
      part: ['snippet'],
      requestBody: { snippet: { playlistId: targetPlaylistId,
        resourceId: { kind: 'youtube#video', videoId: targetVideoId } } }
    });
    return { alreadyAdded: false, itemId: inserted.data?.id || null };
  }

  async function updateBilingualGamePlaylistLocalization(expected) {
    const target='UC8C-RJ78JgAYHcNzptz2r7w';
    if(!expected?.id||typeof expected.id!=='string'||expected.id.length>255||!expected.etag)throw inputError('Playlist identity and ETag required');
    const youtube=await getService();
    const {planBilingualGamePlaylist}=require('./bilingual-game-playlists');
    const [owned,response]=await Promise.all([
      youtube.channels.list({part:['id'],mine:true,fields:'items(id)'}),
      youtube.playlists.list({part:['snippet','status','localizations'],id:[expected.id],
        fields:'items(id,etag,snippet(title,description,channelId,defaultLanguage),status(privacyStatus),localizations)'})
    ]);
    const current=response.data?.items?.[0];
    if(owned.data?.items?.length!==1||owned.data.items[0].id!==target||response.data?.items?.length!==1||current?.id!==expected.id||current.snippet?.channelId!==target)throw Object.assign(Error('Bilingual playlist ownership mismatch'),{status:403});
    if(current.etag!==expected.etag)throw Object.assign(Error('Playlist changed before bilingual localization'),{status:409});
    const source={id:current.id,channelId:target,title:current.snippet.title,description:current.snippet.description||'',
      defaultLanguage:current.snippet.defaultLanguage,privacyStatus:current.status?.privacyStatus,localizations:current.localizations||{}};
    const plan=planBilingualGamePlaylist(source);
    if(!plan)return {changed:false};
    await youtube.playlists.update({part:['snippet','localizations'],requestBody:{id:source.id,
      snippet:{title:source.title,description:source.description,defaultLanguage:source.defaultLanguage||plan.sourceLanguage},
      localizations:{...source.localizations,...plan.patch}}},{headers:{'If-Match':current.etag}});
    return {changed:true,plan};
  }

  async function listPlaylistItemsForVideo(playlistId, videoId, {verifyEmpty=false}={}) {
    if (typeof playlistId!=='string'||!playlistId||playlistId.length>255||!/^[A-Za-z0-9_-]{11}$/.test(videoId||'')) throw inputError('Invalid playlist membership scope');
    const youtube=await getService();
    const result=[],seen=new Set(),tokens=new Set();
    let pageToken=null;
    for(let page=0;page<20;page++){
      const response=await youtube.playlistItems.list({part:['snippet'],playlistId,videoId,maxResults:50,
        ...(pageToken?{pageToken}:{}),fields:'nextPageToken,items(id,snippet(playlistId,resourceId(videoId)))'});
      if(!Array.isArray(response.data?.items))throw Error('Playlist membership response unavailable');
      for(const item of response.data.items){
        if(!item.id||seen.has(item.id)||item.snippet?.playlistId!==playlistId||item.snippet?.resourceId?.videoId!==videoId)throw Error('Playlist membership identity mismatch');
        seen.add(item.id);result.push({id:item.id,playlistId,videoId});
      }
      pageToken=response.data.nextPageToken||null;
      if(!pageToken){
        if(result.length||!verifyEmpty)return result;
        // A filtered empty response is not sufficient evidence to insert again.
        // Scan the owned destination completely, bounded by YouTube's 5,000-item limit.
        const scanned=[],ids=new Set(),pages=new Set();
        let cursor=null;
        for(let index=0;index<100;index++){
          const full=await youtube.playlistItems.list({part:['snippet'],playlistId,maxResults:50,
            ...(cursor?{pageToken:cursor}:{}),fields:'nextPageToken,items(id,snippet(playlistId,resourceId(videoId)))'});
          if(!Array.isArray(full.data?.items))throw Error('Destination inventory unavailable');
          for(const row of full.data.items){
            if(!row.id||ids.has(row.id)||row.snippet?.playlistId!==playlistId||
              !/^[A-Za-z0-9_-]{11}$/.test(row.snippet?.resourceId?.videoId||''))throw Error('Destination inventory identity mismatch');
            ids.add(row.id);
            if(row.snippet.resourceId.videoId===videoId)scanned.push({id:row.id,playlistId,videoId});
          }
          cursor=full.data.nextPageToken||null;
          if(!cursor)return scanned;
          if(pages.has(cursor))throw Error('Destination inventory pagination repeated');
          pages.add(cursor);
        }
        throw Error('Destination inventory incomplete');
      }
      if(tokens.has(pageToken))throw Error('Playlist membership pagination repeated');
      tokens.add(pageToken);
    }
    throw Error('Playlist membership scan incomplete');
  }

  async function removeVerifiedPlaylistItem({playlistId,videoId,itemId}={}){
    if(typeof playlistId!=='string'||!playlistId||playlistId.length>255||!/^[A-Za-z0-9_-]{11}$/.test(videoId||'')||typeof itemId!=='string'||!itemId||itemId.length>255)throw inputError('Invalid playlist removal scope');
    const youtube=await getService();
    const target='UC8C-RJ78JgAYHcNzptz2r7w';
    const channel=await youtube.channels.list({part:['id'],mine:true,fields:'items(id)'});
    if(channel.data?.items?.length!==1||channel.data.items[0].id!==target)throw Error('Playlist cleanup channel identity mismatch');
    const playlists=await youtube.playlists.list({part:['snippet'],id:[playlistId],fields:'items(id,snippet(channelId,title))'});
    const playlist=playlists.data?.items?.[0];
    if(playlists.data?.items?.length!==1||playlist?.id!==playlistId||playlist.snippet?.channelId!==target||!require('./game-playlist-policy').gamePlaylist(playlist.snippet?.title))throw Error('Playlist cleanup ownership or game scope mismatch');
    const current=await youtube.playlistItems.list({part:['snippet'],id:[itemId],fields:'items(id,snippet(playlistId,resourceId(videoId)))'});
    const item=current.data?.items?.[0];
    if(current.data?.items?.length!==1||item?.id!==itemId||item.snippet?.playlistId!==playlistId||item.snippet?.resourceId?.videoId!==videoId)throw Error('Playlist item changed before removal');
    await youtube.playlistItems.delete({id:itemId});
    return {removed:true};
  }

  // Delete only an empty, independently verified duplicate container. This
  // never deletes video resources or changes video/playlist visibility.
  async function retireEmptyGamePlaylist({playlistId,canonicalId,channelId}={}){
    const target='UC8C-RJ78JgAYHcNzptz2r7w';
    const valid=id=>typeof id==='string'&&/^PL[A-Za-z0-9_-]{1,253}$/.test(id);
    if(channelId!==target||!valid(playlistId)||!valid(canonicalId)||playlistId===canonicalId)throw inputError('Invalid duplicate playlist retirement scope');
    const youtube=await getService();
    const channel=await youtube.channels.list({part:['id'],mine:true,fields:'items(id)'});
    if(channel.data?.items?.length!==1||channel.data.items[0].id!==target)throw Error('Duplicate retirement channel mismatch');
    const response=await youtube.playlists.list({part:['snippet','status','contentDetails'],id:[playlistId,canonicalId],
      fields:'items(id,etag,snippet(channelId,title,description),status(privacyStatus,podcastStatus),contentDetails(itemCount))'});
    const entries=response.data?.items;
    if(!Array.isArray(entries)||entries.length!==2||new Set(entries.map(x=>x.id)).size!==2||
       entries.some(x=>x.snippet?.channelId!==target))return {state:'held',reason:'playlist_identity_unverified'};
    const candidate=entries.find(x=>x.id===playlistId),canonical=entries.find(x=>x.id===canonicalId);
    if(!candidate||!canonical)return {state:'held',reason:'playlist_identity_unverified'};
    const {gamePlaylist,canonicalGamePlaylist}=require('./game-playlist-policy');
    const game=gamePlaylist(candidate.snippet.title)?.game,privacy=candidate.status?.privacyStatus;
    const normalized=entries.map(x=>({id:x.id,title:x.snippet.title,channelId:x.snippet.channelId,privacyStatus:x.status?.privacyStatus}));
    if(!game||!['public','private'].includes(privacy)||canonical.status?.privacyStatus!==privacy||
       canonicalGamePlaylist(normalized,target,game,privacy)?.id!==canonicalId||
       candidate.status?.podcastStatus==='enabled'||canonical.status?.podcastStatus==='enabled')return {state:'held',reason:'game_or_visibility_mismatch'};
    if(candidate.snippet.description&&candidate.snippet.description!==canonical.snippet.description)return {state:'held',reason:'unique_playlist_description'};
    if(candidate.contentDetails?.itemCount!==0||!candidate.etag)return {state:'held',reason:'playlist_not_proven_empty'};
    // An unfiltered read, immediately before deletion, must independently
    // confirm an empty standard playlist. Never trust filtered absence.
    const check=await youtube.playlistItems.list({part:['id'],playlistId,maxResults:1,fields:'nextPageToken,items(id),pageInfo(totalResults)'});
    if(!Array.isArray(check.data?.items)||check.data.items.length!==0||check.data.nextPageToken||
       check.data.pageInfo?.totalResults!==0)return {state:'held',reason:'playlist_not_proven_empty'};
    await youtube.playlists.delete({id:playlistId},{headers:{'If-Match':candidate.etag}});
    const after=await youtube.playlists.list({part:['id'],id:[playlistId,canonicalId],fields:'items(id)'});
    if(!Array.isArray(after.data?.items)||after.data.items.length!==1||after.data.items[0].id!==canonicalId)return {state:'unverified',reason:'retirement_not_verified'};
    return {state:'retired',playlistId,canonicalId};
  }

  return { listOwnedPlaylists, listPlaylistVideoIds, createPlaylist, updateJapanesePlaylistLocalization, updateBilingualGamePlaylistLocalization, addVideoToPlaylist, listPlaylistItemsForVideo, removeVerifiedPlaylistItem, retireEmptyGamePlaylist };
}

module.exports = { normalizePlaylistInput, canAddVideoToPlaylist, chooseAutoPlaylist, createYouTubePlaylistClient };
