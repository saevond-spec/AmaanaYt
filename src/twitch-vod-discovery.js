'use strict';

// Twitch-only, read-only VOD discovery. The Helix video API does not expose
// metadata updates. Drafts must never be represented as applied changes.
function createTwitchVodDiscovery({store,twitch,now=Date.now,logger=console}){
  const hour=3600000,day=24*hour,retry=15*60000;
  let failure=null;
  let running=false;
  const clean=value=>String(value||'').replace(/\s+/g,' ').trim();
  function sessionCategory(v,sessions,ownerId,t){
    const streamId=String(v.stream_id||''),id=String(v.id||'');
    if(!/^\d+$/.test(streamId)||!Object.prototype.hasOwnProperty.call(sessions||{},streamId))return null;
    const session=sessions[streamId];
    if(!session||String(session.streamId||'')!==streamId||String(session.vodId||'')!==id||
      String(session.streamUserId||'')!==ownerId||String(v.user_id||'')!==ownerId)return null;
    const start=Date.parse(session.streamStartedAt),seen=Date.parse(session.lastSeenAt),created=Date.parse(v.created_at);
    const duration=String(v.duration||'').match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
    const seconds=duration&&duration[0]?(Number(duration[1]||0)*3600+Number(duration[2]||0)*60+Number(duration[3]||0)):0;
    if(![start,seen,created].every(Number.isFinite)||Math.abs(start-created)>300000||
       !Number.isSafeInteger(seconds)||seconds<=0||seconds>172800||seen<start||seen>t||seen>created+seconds*1000+300000)return null;
    const game=require('./game-playlist-policy').gamePlaylist(session.gameName);
    if(!game?.general||require('./gameplay-intake-guard').isPlaceholderTestTitle(session.streamTitle))return null;
    const titleGame=require('./game-playlist-policy').gameForTitle(v.title);
    if(titleGame&&titleGame!==game.game)return null;
    return {game:game.game,broadcastDate:new Date(created).toISOString().slice(0,10)};
  }
  function draft(v,evidence,category){
    const original=typeof v.title==='string'?v.title:'',title=clean(original);
    const description=typeof v.description==='string'?v.description:'';
    // Preserve source language and factual claims; no invented gameplay,
    // trending keywords, tags, descriptions of unseen footage, or view promises.
    const changes={};
    if(title&&title!==original&&title.length<=140)changes.title=title;
    const normalizedDescription=description.split('\n').map(line=>line.trimEnd()).join('\n').trim();
    if(normalizedDescription!==description&&normalizedDescription.length<=2000)changes.description=normalizedDescription;
    // A blank English description can safely identify the archive by its
    // existing specific game title and observed creation date. This is a
    // review-only metadata summary, not proof of what appears in footage.
    const game=require('./game-playlist-policy').gameForTitle(title);
    const created=Date.parse(v.created_at);
    if(description.trim()===''&&typeof v.description==='string'&&v.language==='en'&&
      game&&title.length<=140&&title.length>=4&&Number.isFinite(created)&&
      !/https?:\/\/|www\.|[@#<>\[\]\u0000-\u001f\u007f]|ignore.*instructions|system prompt|\b(?:giveaway|sponsor|affiliate)\b/iu.test(title)){
      changes.description='Twitch past broadcast: '+title+'\nBroadcast date (UTC): '+new Date(created).toISOString().slice(0,10)+'.';
    }
    // Category is a timestamped observation of the matched live broadcast, not
    // evidence that a particular game appears throughout its archived footage.
    if(!game&&category&&description===''&&v.language==='en'&&title.length>=4&&title.length<=140&&
      !require('./gameplay-intake-guard').isPlaceholderTestTitle(title)&&
      /^(?:live|stream|livestream|gaming|gameplay|live gameplay|playing|chilling)[.! ]*$/i.test(title)){
      changes.description='Twitch past broadcast.\nRecorded stream category: '+category.game+'.\nBroadcast date (UTC): '+category.broadcastDate+'.';
    }
    // Add only links to actual associated clips; never infer unseen gameplay from titles.
    const links=(evidence?.clips||[]).map(c=>'https://clips.twitch.tv/'+c.id).filter(url=>!description.includes(url));
    if(links.length){
      const appended=[changes.description??normalizedDescription,'Clips from this broadcast:',...links].filter(Boolean).join('\n');
      if(appended.length<=2000)changes.description=appended;
    }
    const ready=Object.keys(changes).length>0;
    const holdReasons=ready?[]:[
      ...(!game?['game_identity_not_corroborated']:[]),
      ...(typeof v.description!=='string'?['description_not_observed']:description.trim()!==''?['existing_description_preserved']:[]),
      ...(v.language!=='en'?['language_not_supported_for_context']:[]),
      ...(!title||title.length<4||title.length>140?['title_length_constraint']:[]),
      ...(!evidence||evidence.unavailable?['clip_evidence_missing']:!evidence.clips?.length?['no_matching_clips_returned']:!links.length?['clip_links_already_present']:['clip_append_not_safe'])
    ];
    return {state:ready?'draft_ready':'content_evidence_needed',holdReasons:ready?[]:holdReasons.length?holdReasons:['source_constraints'],
      proposedChanges:changes,metadataApplied:false,gameplayVerified:false,marketVerified:false,
      sourceTitleContextOnly:description.trim()===''&&typeof changes.description==='string'&&changes.description.startsWith('Twitch past broadcast: '),
      sessionCategoryContextOnly:description===''&&typeof changes.description==='string'&&changes.description.startsWith('Twitch past broadcast.\nRecorded stream category: ')};
  }
  async function status(){
    const state=await store.getTwitchVodDiscoveryState();
    return state?{...state,running,stale:state.status!=='scanned'||now()-state.sampleAt>2*hour,automaticWrites:false,writeRoute:'video_producer_required',...(failure?{status:failure,statusDetail:'last scan failed',stale:true}:{}),...(failure||state.status!=='scanned'?{items:[],discovered:null,draftsReady:null,evidenceNeeded:null,measuredVelocity:null}: {})}:
      {status:'not_scanned',running,automaticWrites:false,writeRoute:'video_producer_required',items:[]};
  }
  async function run(){
    if(running)return;
    running=true;
    let prior,t=now(),stateRead=false,saveInFlight=false;
    try{
      prior=await store.getTwitchVodDiscoveryState();
      stateRead=true;
      if(prior?.nextAt>t)return;
      if(!await twitch.isConnected())throw Object.assign(Error('Twitch disconnected'),{status:401});
      const snapshot=await twitch.listRecentArchivedVods({first:100,maxPages:2,includeSnapshot:true});
      const ownerId=String(snapshot?.ownerId||''),rows=snapshot?.videos;
      if(!/^\d+$/.test(ownerId)||!Array.isArray(rows))throw Error('Twitch VOD snapshot invalid');
      if(prior?.ownerId&&prior.ownerId!==ownerId||rows.some(v=>String(v?.user_id||'')!==ownerId))throw Object.assign(Error('Twitch VOD owner mismatch'),{ownerMismatch:true});
      // Round-robin a bounded subset of public archives to enrich descriptions with
      // source-associated clip links. No clip creation or media download.
      const previousEvidence=new Map((prior?.items||[]).map(v=>[v.id,v.clipEvidence?.windowVersion===2?v.clipEvidence:null]));
      const candidates=rows.filter(v=>v.type==='archive'&&v.viewable==='public'&&/^\d+$/.test(String(v.id||'')));
      const unresolved=new Set((prior?.items||[]).filter(v=>v.state==='content_evidence_needed').map(v=>v.id));
      const evidenceTargets=[...new Map(candidates.map(v=>[String(v.id),v])).values()].filter(v=>{
        const old=previousEvidence.get(String(v.id));return !old||t-old.checkedAt>=day;
      }).sort((a,b)=>{
        // First use one slot for the oldest evidence across the whole catalog;
        // remaining slots favor unresolved metadata, without extra API calls.
        return (previousEvidence.get(String(a.id))?.checkedAt||0)-(previousEvidence.get(String(b.id))?.checkedAt||0)||String(a.id).localeCompare(String(b.id));
      });
      if(evidenceTargets.length>1){
        const first=evidenceTargets.shift();
        evidenceTargets.sort((a,b)=>Number(unresolved.has(String(b.id)))-Number(unresolved.has(String(a.id))));
        evidenceTargets.unshift(first);
      }
      evidenceTargets.splice(3);
      for(const v of evidenceTargets){
        if(typeof twitch.listClipsForVod!=='function')break;
        try{
          const result=await twitch.listClipsForVod(v,{maxPages:1});
          if(!Array.isArray(result))throw Error('invalid clip list');
          const clips=[...new Map(result.filter(c=>String(c?.video_id||'')===String(v.id)&&String(c.broadcaster_id||'')===ownerId&&/^[A-Za-z0-9_-]{1,100}$/.test(String(c.id||''))&&Number.isSafeInteger(c.view_count)&&c.view_count>=0).map(c=>[c.id,{id:c.id,views:c.view_count}])).values()].sort((a,b)=>b.views-a.views||a.id.localeCompare(b.id)).slice(0,3);
          previousEvidence.set(String(v.id),{checkedAt:t,clips,windowVersion:2});
        }catch(error){if([401,403,429].includes(Number(error.status)))throw error;previousEvidence.set(String(v.id),{checkedAt:t,clips:[],unavailable:true,windowVersion:2});}
      }
      let sessions={},retainedCategories={};
      if(typeof store.getTwitchHighlightDiscoveryState==='function'){
        try{const cached=await store.getTwitchHighlightDiscoveryState();
          if(cached?.liveSessions&&typeof cached.liveSessions==='object'&&!Array.isArray(cached.liveSessions))sessions=cached.liveSessions;
          if(cached?.archiveCategoryEvidence&&typeof cached.archiveCategoryEvidence==='object'&&!Array.isArray(cached.archiveCategoryEvidence))retainedCategories=cached.archiveCategoryEvidence;
        }catch{logger.warn?.('Atlas cached session evidence unavailable');}
      }
      const seen=new Set(),previous=new Map((prior?.items||[]).map(v=>[v.id,v]));
      const items=[];
      for(const v of rows){
        const id=String(v.id||'');
        if(!ownerId||String(v.user_id||'')!==ownerId||!/^\d+$/.test(id)||seen.has(id)||v.type!=='archive'||v.viewable!=='public')continue;
        const created=Date.parse(v.created_at),views=v.view_count;
        if(!Number.isFinite(created)||created>t||!Number.isSafeInteger(views)||views<0)continue;
        seen.add(id);
        const old=previous.get(id),elapsed=old?(t-old.sampleAt)/hour:0;
        const cached=previousEvidence.get(id);const clipEvidence=cached&&cached.checkedAt<=t&&t-cached.checkedAt<day?cached:null;
        const gain=old&&Number.isSafeInteger(old.views)&&elapsed>=0.5&&views>=old.views?(views-old.views)/elapsed:null;
        // Reconcile exact public metadata against the previous evidence-backed draft.
        // This proves a matching saved value, not who made the change.
        const priorDraft=old?.proposedChanges;
        const fields=Object.keys(priorDraft||{}).filter(k=>['title','description'].includes(k));
        const matched=fields.length>0&&fields.every(k=>typeof priorDraft[k]==='string'&&v[k]===priorDraft[k]);
        const receipt=matched?{observedAt:t,fields,values:Object.fromEntries(fields.map(k=>[k,v[k]])),source:'public_api_readback',automatedWrite:false}:old?.editReceipt;
        const editReceipt=receipt?.fields?.every(k=>['title','description'].includes(k)&&v[k]===receipt.values?.[k])?receipt:null;
        items.push({id,editReceipt,title:typeof v.title==='string'?v.title.slice(0,500):'',language:typeof v.language==='string'?v.language:null,
          videoUrl:'https://www.twitch.tv/videos/'+id,views,createdAt:new Date(created).toISOString(),
          sampleAt:t,ageHours:(t-created)/hour,viewsPerDay:24*views/Math.max(24,(t-created)/hour),
          recentViewsPerHour:gain,clipEvidence,...draft(v,clipEvidence,sessionCategory(v,retainedCategories,ownerId,t)||sessionCategory(v,sessions,ownerId,t))});
      }
      items.sort((a,b)=>a.viewsPerDay-b.viewsPerDay||b.ageHours-a.ageHours||a.id.localeCompare(b.id));
      const holdReasons={};
      for(const item of items)for(const reason of item.holdReasons)holdReasons[reason]=(holdReasons[reason]||0)+1;
      const state={version:1,ownerId,status:'scanned',sampleAt:t,nextAt:t+hour,holdReasons,
        automaticWrites:false,writeRoute:'video_producer_required',
        scanLimit:200,coverageComplete:false,discovered:items.length,draftsReady:items.filter(v=>v.state==='draft_ready').length,
        evidenceNeeded:items.filter(v=>v.state==='content_evidence_needed').length,measuredVelocity:items.filter(v=>v.recentViewsPerHour!==null).length,
        clipEvidenceCovered:items.filter(v=>v.clipEvidence&&!v.clipEvidence.unavailable).length,
        observedMatchingEdits:items.filter(v=>v.editReceipt).length,
        sourceTitleContextDrafts:items.filter(v=>v.sourceTitleContextOnly).length,
        sessionCategoryContextDrafts:items.filter(v=>v.sessionCategoryContextOnly).length,
        clipLinkedDrafts:items.filter(v=>v.proposedChanges.description&&v.clipEvidence?.clips?.length).length,
        items};
      saveInFlight=true;
      await store.saveTwitchVodDiscoveryState(state);
      saveInFlight=false;
      failure=null;
      logger.info?.('Twitch VOD discovery: '+JSON.stringify({discovered:state.discovered,draftsReady:state.draftsReady,evidenceNeeded:state.evidenceNeeded,measuredVelocity:state.measuredVelocity,clipEvidenceCovered:state.clipEvidenceCovered,clipLinkedDrafts:state.clipLinkedDrafts,sourceTitleContextDrafts:state.sourceTitleContextDrafts,sessionCategoryContextDrafts:state.sessionCategoryContextDrafts,holdReasons:state.holdReasons,observedMatchingEdits:state.observedMatchingEdits,automaticWrites:false}));
      return state;
    }catch(error){
      failure=error.ownerMismatch?'owner_mismatch':[401,403].includes(Number(error.status))?'authorization_blocked':Number(error.status)===429?'rate_limited':'scan_failed';
      const priorItems=Array.isArray(prior?.items)?prior.items:[];
      if(stateRead&&!saveInFlight)await store.saveTwitchVodDiscoveryState({...prior,status:failure,lastFailureAt:t,nextAt:t+(failure==='rate_limited'?hour:retry),items:priorItems});
      logger.warn?.('Twitch VOD discovery blocked: '+failure);
      throw error;
    }finally{running=false;}
  }
  return {run,status};
}
module.exports={createTwitchVodDiscovery};
