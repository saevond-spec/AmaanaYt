'use strict';

function isGta6Title(value) {
  return /\b(?:gta|grand[\s._-]+theft[\s._-]+auto)[\s._-]*(?:6|vi)\b/i.test(String(value||'').normalize('NFKC'));
}

function isGeneralGta6Playlist(value) {
  const title=String(value||'').normalize('NFKC').toLowerCase().replace(/[\s._-]+/g,' ').trim();
  return /^(?:gta ?(?:6|vi)|grand theft auto ?(?:6|vi))$/.test(title);
}

function createGta6PlaylistWorker({store,youtube,callApi,quotaDate,nextQuotaReset,dailyLimit=30,now=Date.now,invalidatePlaylists=()=>{}}) {
  const target='UC8C-RJ78JgAYHcNzptz2r7w';
  let running=false,offset=0,retryAt=0;
  const validId=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id);
  async function run(){
    if(running||now()<retryAt)return {skipped:true};
    running=true;
    try{
      // A restart must not cause repeat provider scans after the persisted
      // daily allowance is exhausted. The later reservation still gates writes.
      if(typeof store.playlistAutoBudget==='function'){
        const budget=await store.playlistAutoBudget('public',quotaDate(now()));
        if(Number.isSafeInteger(budget?.used)&&budget.used>=dailyLimit){
          retryAt=nextQuotaReset(now());
          return {skipped:true,dailyLimit:true,reason:'persisted_daily_limit'};
        }
      }
      const candidates=await store.listPublicGta6Candidates(target);
      if(!Array.isArray(candidates)||candidates.length>5000)throw Error('GTA 6 candidate catalog exceeds safe bound');
      const ids=[...new Set(candidates.filter(validId))];
      if(!ids.length)return {catalogMatches:0,covered:0,remaining:0,newlyAdded:0};
      const channel=await callApi(()=>youtube.ownedChannel());
      if(channel?.id!==target)throw Error('GTA 6 playlist target channel mismatch');
      if(typeof youtube.assertTargetChannel==='function')await callApi(()=>youtube.assertTargetChannel(channel.id));
      const playlists=await callApi(()=>youtube.listOwnedPlaylists());
      if(!Array.isArray(playlists))throw Error('Owned playlist listing unavailable');
      const matching=playlists.filter(p=>p.id&&p.channelId===target&&p.privacyStatus==='public'&&isGeneralGta6Playlist(p.title));
      matching.sort((a,b)=>Number(b.title.trim().toLowerCase()==='gta 6')-Number(a.title.trim().toLowerCase()==='gta 6')||String(a.id).localeCompare(String(b.id)));
      let playlist=matching[0]||null;
      let membership=new Set(playlist?await callApi(()=>youtube.listPlaylistVideoIds(playlist.id)):[]);
      const report=()=>({playlistId:playlist?.id||null,playlistTitle:playlist?.title||null,catalogMatches:ids.length,covered:ids.filter(id=>membership.has(id)).length,remaining:ids.filter(id=>!membership.has(id)).length,newlyAdded:0});
      const missing=ids.filter(id=>!membership.has(id));
      if(!missing.length){offset=0;return report();}
      if(offset>=missing.length)offset=0;
      const batch=missing.slice(offset,offset+50);
      const rows=await callApi(()=>youtube.videoMetadata(batch));
      const batchSet=new Set(batch);
      const eligible=[...new Set(rows.filter(v=>batchSet.has(v.id)&&v.snippet?.channelId===target&&v.status?.privacyStatus==='public'&&isGta6Title(v.snippet.title)).map(v=>v.id))];
      if(!eligible.length){offset=(offset+batch.length)%missing.length;return report();}
      async function reserve(){
        const slot=await store.reservePlaylistAutoSlot('public',dailyLimit,quotaDate(now()));
        if(!slot?.allowed){retryAt=nextQuotaReset(now());return false;}
        return true;
      }
      if(!playlist){
        if(playlists.length>=1000)throw Error('Playlist list may be incomplete; creation stopped');
        if(!await reserve())return {...report(),dailyLimit:true};
        const created=await callApi(()=>youtube.createPlaylist({title:'GTA 6',description:'Public Grand Theft Auto VI videos from Saevond.',privacyStatus:'public'}));
        invalidatePlaylists();
        const refreshed=await callApi(()=>youtube.listOwnedPlaylists());
        playlist=refreshed.find(p=>p.id===created?.id&&p.channelId===target&&p.privacyStatus==='public'&&isGeneralGta6Playlist(p.title));
        if(!playlist)throw Error('New GTA 6 playlist ownership could not be verified');
        membership=new Set(await callApi(()=>youtube.listPlaylistVideoIds(playlist.id)));
      }
      const writes=[];
      let capped=false;
      for(const videoId of eligible){
        if(membership.has(videoId))continue;
        if(!await reserve()){capped=true;break;}
        const result=await callApi(()=>youtube.addVideoToPlaylist({playlistId:playlist.id,videoId}));
        writes.push({videoId,alreadyAdded:result?.alreadyAdded===true});
      }
      if(writes.length)membership=new Set(await callApi(()=>youtube.listPlaylistVideoIds(playlist.id)));
      const confirmed=writes.filter(w=>membership.has(w.videoId));
      for(const w of confirmed){
        if(typeof store.markSeoPlaylistResult==='function')await store.markSeoPlaylistResult(w.videoId,{state:w.alreadyAdded?'already_added':'added',playlistId:playlist.id,playlistTitle:playlist.title,privacyStatus:'public',route:'gta6_exact_title'});
      }
      offset=confirmed.length?0:(offset+batch.length)%missing.length;
      return {...report(),newlyAdded:confirmed.filter(w=>!w.alreadyAdded).length,unverifiedWrites:writes.length-confirmed.length,dailyLimit:capped};
    }finally{running=false;}
  }
  return {run};
}

module.exports = { isGta6Title, isGeneralGta6Playlist, createGta6PlaylistWorker };
