'use strict';

// Twitch-only, read-only VOD discovery. The Helix video API does not expose
// metadata updates. Drafts must never be represented as applied changes.
function createTwitchVodDiscovery({store,twitch,now=Date.now,logger=console}){
  const hour=3600000,day=24*hour;
  let running=false;
  const clean=value=>String(value||'').replace(/\s+/g,' ').trim();
  function draft(v){
    const original=typeof v.title==='string'?v.title:'',title=clean(original);
    const description=typeof v.description==='string'?v.description:'';
    // Preserve source language and factual claims; no invented gameplay,
    // trending keywords, tags, descriptions of unseen footage, or view promises.
    const changes={};
    if(title&&title!==original&&title.length<=140)changes.title=title;
    const normalizedDescription=description.split('\n').map(line=>line.trimEnd()).join('\n').trim();
    if(normalizedDescription!==description&&normalizedDescription.length<=2000)changes.description=normalizedDescription;
    return {state:Object.keys(changes).length?'draft_ready':'content_evidence_needed',
      proposedChanges:changes,metadataApplied:false,gameplayVerified:false,marketVerified:false};
  }
  async function status(){
    const state=await store.getTwitchVodDiscoveryState();
    return state?{...state,running,automaticWrites:false,writeRoute:'video_producer_required'}:
      {status:'not_scanned',running,automaticWrites:false,writeRoute:'video_producer_required',items:[]};
  }
  async function run(){
    if(running)return;
    running=true;
    try{
      const prior=await store.getTwitchVodDiscoveryState(),t=now();
      if(prior?.nextAt>t)return;
      if(!await twitch.isConnected())return;
      const rows=await twitch.listRecentArchivedVods({first:100,maxPages:2});
      const owners=new Set(rows.map(v=>String(v.user_id||'')).filter(Boolean));
      if(owners.size>1||prior?.ownerId&&owners.size&& !owners.has(prior.ownerId))throw Error('Twitch VOD owner mismatch');
      const ownerId=prior?.ownerId||[...owners][0]||null;
      const seen=new Set(),previous=new Map((prior?.items||[]).map(v=>[v.id,v]));
      const items=[];
      for(const v of rows){
        const id=String(v.id||'');
        if(!ownerId||String(v.user_id||'')!==ownerId||!/^\d+$/.test(id)||seen.has(id)||v.type!=='archive'||v.viewable!=='public')continue;
        const created=Date.parse(v.created_at),views=v.view_count;
        if(!Number.isFinite(created)||created>t||!Number.isSafeInteger(views)||views<0)continue;
        seen.add(id);
        const old=previous.get(id),elapsed=old?(t-old.sampleAt)/hour:0;
        const gain=old&&Number.isSafeInteger(old.views)&&elapsed>=0.5&&views>=old.views?(views-old.views)/elapsed:null;
        items.push({id,title:typeof v.title==='string'?v.title.slice(0,500):'',language:typeof v.language==='string'?v.language:null,
          videoUrl:'https://www.twitch.tv/videos/'+id,views,createdAt:new Date(created).toISOString(),
          sampleAt:t,ageHours:(t-created)/hour,viewsPerDay:24*views/Math.max(24,(t-created)/hour),
          recentViewsPerHour:gain,...draft(v)});
      }
      items.sort((a,b)=>a.viewsPerDay-b.viewsPerDay||b.ageHours-a.ageHours||a.id.localeCompare(b.id));
      const state={version:1,ownerId,status:'scanned',sampleAt:t,nextAt:t+hour,
        scanLimit:200,coverageComplete:false,discovered:items.length,draftsReady:items.filter(v=>v.state==='draft_ready').length,
        evidenceNeeded:items.filter(v=>v.state==='content_evidence_needed').length,measuredVelocity:items.filter(v=>v.recentViewsPerHour!==null).length,
        items};
      await store.saveTwitchVodDiscoveryState(state);
      logger.info?.('Twitch VOD discovery: '+JSON.stringify({discovered:state.discovered,draftsReady:state.draftsReady,evidenceNeeded:state.evidenceNeeded,measuredVelocity:state.measuredVelocity,automaticWrites:false}));
      return state;
    }finally{running=false;}
  }
  return {run,status};
}
module.exports={createTwitchVodDiscovery};
