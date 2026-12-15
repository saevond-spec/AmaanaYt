'use strict';
// Explicit game names only. Format labels are not separate games.
// No game is inferred from unrelated tags, descriptions or market trends.
const aliases=[
 ['GTA 6',/\b(?:gta|grand[\s._-]+theft[\s._-]+auto)[\s._-]*(?:6|vi)\b/i],
 ['GTA 5',/\b(?:gta|grand[\s._-]+theft[\s._-]+auto)[\s._-]*(?:5|v)\b/i],
 ['GTA Online',/\b(?:gta|grand[\s._-]+theft[\s._-]+auto)[\s._-]+online\b/i],
 ['ARC Raiders',/\barc\s+raiders\b/i],['NARAKA: BLADEPOINT',/\bnaraka(?:[\s:._-]+bladepoint)?\b/i],
 ['Apex Legends',/\bapex\s+legends\b/i],['Days Gone',/\bdays\s+gone\b/i],
 ['Super Animal Royale',/\bsuper\s+animal\s+royale\b/i],['Metal Gear Solid V',/\bmetal\s+gear\s+solid\s+(?:v|5)\b/i],
 ['Off The Grid',/\boff\s+the\s+grid\b/i],['Fortnite',/\bfortnite\b/i],
 ['Minecraft',/\bminecraft\b/i],['Roblox',/\broblox\b/i],
 ['Mortal Kombat 1',/\bmortal\s+kombat\s+(?:1|one)\b/i],['Mortal Kombat 11',/\bmortal\s+kombat\s+11\b/i],
 ['Call of Duty: Warzone',/\b(?:call\s+of\s+duty[\s:._-]+)?warzone\b/i],
 ['Red Dead Redemption 2',/\b(?:red\s+dead\s+redemption\s+2|rdr2)\b/i],
 ['Overwatch 2',/\boverwatch\s+2\b/i],['Marvel Rivals',/\bmarvel\s+rivals\b/i]
];
const {titles}=require('./game-title-localizations');
const norm=s=>String(s||'').normalize('NFKC').trim();
const localizedAliases=Object.entries(titles).map(([game,title])=>[game,norm(title)]);
function localizedMatches(title){
 const text=norm(title);
 return localizedAliases.filter(([game,alias])=>{
  let offset=text.indexOf(alias);
  while(offset>=0){
   // Avoid GTA V matching the prefix of GTA VI or numbered editions.
   const following=text[offset+alias.length]||'';
   if(!/[A-Za-z0-9]/.test(alias.slice(-1))||!/[A-Za-z0-9]/.test(following))return true;
   offset=text.indexOf(alias,offset+1);
  }
  return false;
 }).map(([game])=>game);
}
function gameForTitle(title){
 const matches=new Set([...aliases.filter(([,re])=>re.test(norm(title))).map(([game])=>game),...localizedMatches(title)]);
 return matches.size===1?[...matches][0]:null;
}
function gamePlaylist(title){
 // Manage only exact names, same-game bilingual labels and explicit format suffixes.
 const raw=norm(title);
 const base=raw.replace(/(?:[\s:|_–—-]+(?:gameplay|videos?|livestreams?|live streams?|live|streams?|shorts?|highlights?|clips?|vods?)|[\s:|_–—-]*(?:ライブ配信|ライブ|配信|ショート動画|ショート|ゲームプレイ|ハイライト|動画|クリップ))$/i,'').trim();
 const exact=value=>{
  const matches=new Set([...aliases.filter(([,re])=>{const m=value.match(re);return m&&m[0].length===value.length;}).map(([game])=>game),...localizedAliases.filter(([,alias])=>alias===value).map(([game])=>game)]);
  return matches.size===1?[...matches][0]:null;
 };
 const whole=exact(base);
 if(whole)return {game:whole,general:base===raw};
 const parts=base.split(/\s+[|/–—-]\s+/);
 const matches=parts.map(exact);
 return parts.length===2&&matches.every(Boolean)&&matches[0]===matches[1]?{game:matches[0],general:base===raw}:null;
}
function canonicalGamePlaylist(playlists,channelId,game,privacyStatus){
 const eligible=playlists.filter(p=>p?.id&&p.channelId===channelId&&gamePlaylist(p.title)?.game===game&&gamePlaylist(p.title)?.general&&p.privacyStatus===privacyStatus);
 eligible.sort((a,b)=>Number(norm(b.title).toLowerCase()===game.toLowerCase())-Number(norm(a.title).toLowerCase()===game.toLowerCase())||String(a.id).localeCompare(String(b.id)));
 return eligible[0]||null;
}
function duplicateGamePlaylists(playlists,channelId){
 return playlists.flatMap(p=>{
  if(!p?.id||p.channelId!==channelId||!['public','private'].includes(p.privacyStatus))return [];
  const game=gamePlaylist(p.title)?.game;
  if(!game)return [];
  const canonical=canonicalGamePlaylist(playlists,channelId,game,p.privacyStatus);
  return canonical&&canonical.id!==p.id?[{playlistId:p.id,canonicalId:canonical.id,game,privacyStatus:p.privacyStatus}]:[];
 });
}
function selectGamePlaylist(video,playlists,channelId){
 const game=gameForTitle(video?.snippet?.title);
 const privacy=video?.status?.privacyStatus;
 if(!game||!['public','private','unlisted'].includes(privacy))return null;
 const managed=playlists.filter(p=>p?.id&&p.channelId===channelId&&gamePlaylist(p.title));
 return {game,managed,canonical:canonicalGamePlaylist(managed,channelId,game,privacy==='public'?'public':'private')};
}
async function reconcileGameVideo({videoId,playlists,channelId,youtube,callApi,reserve,allowCreate=false,invalidatePlaylists=()=>{}}){
 const rows=await callApi(()=>youtube.videoMetadata([videoId]));
 const video=Array.isArray(rows)&&rows.length===1&&rows[0].id===videoId?rows[0]:null;
 if(!video||video.snippet?.channelId!==channelId)return {state:'manual_review',reason:'video_identity_unverified'};
 let selected=selectGamePlaylist(video,playlists,channelId);
 if(!selected)return {state:'no_match',reason:'no_confident_game_identity',needsReview:true};
 // Only the target-channel coordinator opts in to creating missing canonical
 // destinations. Re-read the full owned list before creation: cached absence
 // is not sufficient, and an uncertain insert must never trigger a blind retry.
 if(!selected.canonical&&allowCreate&&typeof youtube.createPlaylist==='function'&&typeof youtube.listOwnedPlaylists==='function'){
  const refresh=async()=>{
   const fresh=await callApi(()=>youtube.listOwnedPlaylists());
   if(!Array.isArray(fresh)||fresh.length>=1000||fresh.some(p=>!p?.id||p.channelId!==channelId)||new Set(fresh.map(p=>p.id)).size!==fresh.length)throw Error('Canonical playlist inventory incomplete');
   invalidatePlaylists();
   return fresh;
  };
  selected=selectGamePlaylist(video,await refresh(),channelId);
  if(!selected?.canonical){
   const privacyStatus=video.status.privacyStatus==='public'?'public':'private';
   if(!await reserve(privacyStatus))return {state:'daily_limit',privacyStatus};
   const created=await callApi(()=>youtube.createPlaylist({title:selected.game,description:'',privacyStatus}));
   const fresh=await refresh();
   const confirmed=fresh.find(p=>p.id===created?.id&&p.privacyStatus===privacyStatus&&gamePlaylist(p.title)?.game===selected.game&&gamePlaylist(p.title)?.general);
   if(!confirmed)return {state:'retry',reason:'canonical_creation_unverified'};
   selected=selectGamePlaylist(video,fresh,channelId);
  }
 }
 if(!selected?.canonical)return {state:'no_match',reason:'no_confident_general_game_playlist',needsReview:true};
 const {canonical,managed}=selected;
 // All managed memberships must be readable before any mutation.
 const current=new Map();
 for(const p of managed){
  const entries=await callApi(()=>youtube.listPlaylistItemsForVideo(p.id,videoId,{verifyEmpty:p.id===canonical.id}));
  if(!Array.isArray(entries)||entries.some(e=>e.videoId!==videoId||e.playlistId!==p.id||!e.id))throw Error('Incomplete game membership evidence');
  current.set(p.id,entries);
 }
 let inserted=false,removed=0;
 let keep=current.get(canonical.id);
 const bucket=canonical.privacyStatus==='public'?'public':'private';
 if(!keep.length){
  if(!await reserve(bucket))return {state:'daily_limit',privacyStatus:bucket};
  await callApi(()=>youtube.addVideoToPlaylist({playlistId:canonical.id,videoId}));
  inserted=true;
  keep=await callApi(()=>youtube.listPlaylistItemsForVideo(canonical.id,videoId,{verifyEmpty:true}));
  if(!keep.length)return {state:'retry',reason:'destination_membership_unverified'};
 }
 if(keep.some(e=>e.videoId!==videoId||e.playlistId!==canonical.id||!e.id))throw Error('Destination identity unverified');
 const retained=keep[0].id;
 const extras=[...keep.slice(1).map(e=>({p:canonical,e})),...managed.filter(p=>p.id!==canonical.id).flatMap(p=>current.get(p.id).map(e=>({p,e})))];
 for(const {p,e} of extras){
  // Keep at least one confirmed destination entry; never remove the video itself.
  const dest=await callApi(()=>youtube.listPlaylistItemsForVideo(canonical.id,videoId,{verifyEmpty:true}));
  if(!dest.some(x=>x.id===retained&&x.videoId===videoId&&x.playlistId===canonical.id))return {state:'retry',reason:'destination_changed'};
  const removalBucket=p.privacyStatus==='public'?'public':'private';
  if(!await reserve(removalBucket))return {state:'daily_limit',privacyStatus:removalBucket,removed};
  await callApi(()=>youtube.removeVerifiedPlaylistItem({playlistId:p.id,videoId,itemId:e.id}));
  const after=await callApi(()=>youtube.listPlaylistItemsForVideo(p.id,videoId));
  if(after.some(x=>x.id===e.id))return {state:'retry',reason:'removal_unverified',removed};
  removed++;
 }
 // Fresh canonical read; other managed entries were independently verified removed.
 const final=await callApi(()=>youtube.listPlaylistItemsForVideo(canonical.id,videoId,{verifyEmpty:true}));
 if(final.length!==1||final[0].id!==retained)return {state:'retry',reason:'canonical_membership_not_unique'};
 return {state:inserted?'added':'already_added',playlistId:canonical.id,playlistTitle:canonical.title,privacyStatus:canonical.privacyStatus,removed,gameMembershipVerified:true};
}
module.exports={gameForTitle,gamePlaylist,selectGamePlaylist,canonicalGamePlaylist,duplicateGamePlaylists,reconcileGameVideo};
