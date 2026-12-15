'use strict';

const { isYouTubeAuthorizationError } = require('./channel-tags');

function createChannelMonetizationInventory({store,youtube,callApi,now=Date.now,archivePagesPerCycle=3}) {
  const archiveBatch=Number.isSafeInteger(archivePagesPerCycle)?Math.max(1,Math.min(3,archivePagesPerCycle)):1;
  const target='UC8C-RJ78JgAYHcNzptz2r7w', minute=60_000,day=1440*minute;
  const valid=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id);
  const globalStop=error=>Boolean(error?.youtubeDataApiQuotaBlock)||isYouTubeAuthorizationError(error);
  const archiveSupported=()=>typeof youtube.completedBroadcastPage==='function'&&typeof youtube.getBroadcastMonetization==='function'&&typeof youtube.enableArchivedBroadcastAds==='function';
  const initial=()=>({version:1,channelId:target,mode:'full',cursor:null,cycle:1,tokens:[],videos:{},lastComplete:null,lastPageAt:null,lastSuccess:null,nextAt:0,failures:0,error:null});
  let forceRequested=false,running=false;
  async function load(){
    const s=await store.getMonetizationInventory();
    if(!s)return initial();
    if(s.version!==1||s.channelId!==target||!s.videos||!['full','head','idle'].includes(s.mode))throw Error('Unexpected inventory state');
    return s;
  }
  function contentKind(row){
    if(!row)return null;
    if(row.liveStreamingDetails?.actualEndTime)return 'completed_broadcast';
    if(row.liveStreamingDetails||['live','upcoming'].includes(row.snippet?.liveBroadcastContent))return 'broadcast';
    if(row.snippet?.liveBroadcastContent==='none')return 'nonbroadcast';
    return null;
  }
  // Compare GTA-labelled public content with the same evidence TTL as the
  // channel-wide report; title matching is not a claim about actual footage.
  function gtaAudit(s,t){
    const out={titleMatches:0,public:0,nonpublic:0,visibilityUnknown:0,verifiedOn:0,verifiedOff:0,restricted:0,unverified:0,archived:0,nonbroadcast:0,unknownType:0,newlyActivated:0};
    for(const v of Object.values(s.videos)){
      if(typeof v.title!=='string'||!/(?:\bgta\s*[-:]?\s*(?:6|vi)\b|\bgrand\s+theft\s+auto\s*(?:6|vi)\b)/i.test(v.title))continue;
      out.titleMatches++;
      if(['private','unlisted'].includes(v.privacy)){out.nonpublic++;continue;}
      if(v.privacy!=='public'){out.visibilityUnknown++;continue;}
      out.public++;
      if(v.archived||['broadcast','completed_broadcast'].includes(v.contentKind))out.archived++;
      else if(v.contentKind==='nonbroadcast')out.nonbroadcast++;
      else out.unknownType++;
      const fresh=Number.isFinite(v.checkedAt)&&v.checkedAt<=t&&t-v.checkedAt<=day;
      if(fresh&&v.monetization==='on')out.verifiedOn++;
      else if(fresh&&v.monetization==='off')out.verifiedOff++;
      else if(fresh&&v.monetization==='ineligible')out.restricted++;
      else out.unverified++;
      if(fresh&&v.monetization==='on'&&Number.isFinite(v.enabledAt)&&v.enabledAt<=t&&t-v.enabledAt<=day)out.newlyActivated++;
    }
    return out;
  }
  function summarize(s){
    const t=now(),c={totalDiscovered:0,publicVideos:0,monetized:0,restricted:0,eligibleOff:0,unverified:0,nonpublic:0,visibilityUnknown:0,newlyMonetized:0};
    const unresolved={broadcast:0,nonbroadcast:0,unknown:0,unmatchedBroadcast:0};
    for(const v of Object.values(s.videos)){
      c.totalDiscovered++;
      if(['private','unlisted'].includes(v.privacy)){c.nonpublic++;continue;}
      if(v.privacy!=='public'){c.visibilityUnknown++;continue;}
      c.publicVideos++;
      if(!Number.isFinite(v.checkedAt)||v.checkedAt>t||t-v.checkedAt>day)c.unverified++;
      else if(v.monetization==='on')c.monetized++;
      else if(v.monetization==='ineligible')c.restricted++;
      else if(v.monetization==='off')c.eligibleOff++;
      else c.unverified++;
      if(!Number.isFinite(v.checkedAt)||v.checkedAt>t||t-v.checkedAt>day||!['on','off','ineligible'].includes(v.monetization)){
        if(v.archived||['broadcast','completed_broadcast'].includes(v.contentKind)){
          unresolved.broadcast++;
          if(v.directProbeMatched===false)unresolved.unmatchedBroadcast++;
        }else if(v.contentKind==='nonbroadcast')unresolved.nonbroadcast++;
        else unresolved.unknown++;
      }
      if(v.monetization==='on'&&Number.isFinite(v.checkedAt)&&v.checkedAt<=t&&t-v.checkedAt<=day&&Number.isFinite(v.enabledAt)&&v.enabledAt<=t&&t-v.enabledAt<=day)c.newlyMonetized++;
    }
    const eligible=c.monetized+c.eligibleOff,complete=!!s.lastComplete&&s.mode!=='full';
    const a=s.archiveScan;
    const archive=a?{pages:a.pages,checked:a.checked,attempts:a.attempts,verifiedEnabled:a.verifiedEnabled,errors:a.errors,lastComplete:a.lastComplete||null,lastError:a.lastError||null,nextAt:a.nextAt,directProbed:a.directProbed||0,directMatches:a.directMatches||0,directError:a.directError||null,scanError:a.scanError||null,scanRetryAt:a.scanRetryAt||null}:null;
    return {...c,coveragePercent:complete&&!c.unverified&&!c.visibilityUnknown&&eligible?100*c.monetized/eligible:null,knownEligibleCoverage:eligible?100*c.monetized/eligible:null,inventoryComplete:complete,lastFullScan:s.lastComplete,lastSuccessfulScan:s.lastSuccess,lastPageAt:s.lastPageAt,phase:s.mode,queued:forceRequested,running,nextAttemptAt:s.nextAt?new Date(s.nextAt).toISOString():null,error:s.error,regularVideoAction:'studio_required',shortsModuleStatus:'unverified',unverifiedContentTypes:unresolved,gtaTitleAudit:gtaAudit(s,t),regularCapabilityProbe:s.regularCapabilityProbe||null,archiveScan:archive};
  }
  // Never treat absent/expired evidence as eligible or as ads switched off.
  function studioQueue(s,{offset=0,limit=25,group='all'}={}){
    if(!['all','nonbroadcast','broadcast','unknown','verified_off'].includes(group))throw Error('Invalid Studio queue group');
    const t=now(), rows=[];
    for(const [id,v] of Object.entries(s.videos)){
      if(!valid(id)||v.privacy!=='public')continue;
      const fresh=Number.isFinite(v.checkedAt)&&v.checkedAt<=t&&t-v.checkedAt<=day;
      if(fresh&&['on','ineligible'].includes(v.monetization))continue;
      rows.push({videoId:id,title:typeof v.title==='string'?v.title.slice(0,100):null,
        state:fresh&&v.monetization==='off'?'verified_eligible_off':'verification_required',
        contentGroup:v.archived||['broadcast','completed_broadcast'].includes(v.contentKind)?'broadcast':v.contentKind==='nonbroadcast'?'nonbroadcast':'unknown',
        studioUrl:'https://studio.youtube.com/video/'+id+'/edit'});
    }
    rows.sort((a,b)=>(a.state==='verified_eligible_off'?0:1)-(b.state==='verified_eligible_off'?0:1)||a.videoId.localeCompare(b.videoId));
    const start=Math.max(0,Number.isSafeInteger(offset)?offset:0);
    const size=Math.max(1,Math.min(50,Number.isSafeInteger(limit)?limit:25));
    const groups={verifiedEligibleOff:0,broadcast:0,nonbroadcast:0,unknown:0};
    for(const row of rows){if(row.state==='verified_eligible_off')groups.verifiedEligibleOff++;
      else groups[row.contentGroup]++;}
    const selected=rows.filter(row=>group==='all'||(group==='verified_off'?row.state==='verified_eligible_off':row.contentGroup===group));
    return {targetChannelId:target,total:selected.length,allPending:rows.length,group,offset:start,limit:size,
      actionGroups:groups,bulkReviewRecommended:true,eligibilityMustBeVerified:true,
      nextOffset:start+size<selected.length?start+size:null,items:selected.slice(start,start+size),
      inventoryComplete:!!s.lastComplete&&s.mode!=='full',studioConnection:'required',
      shortsRevenueStatus:'unverified',automaticStudioWrites:false,
      contentUrl:'https://studio.youtube.com/channel/'+target+'/videos',
      earnUrl:'https://studio.youtube.com/channel/'+target+'/monetization'};
  }
  function recordArchive(s,b,t){
    if(!valid(b?.id)||b.snippet?.channelId!==target||b.status?.lifeCycleStatus!=='complete')return;
    const v=s.videos[b.id]||{},privacy=b.status?.privacyStatus;
    if(!['public','private','unlisted'].includes(privacy))return;
    const m=b.monetizationDetails||{};
    const monetization=privacy!=='public'?null:m.adsMonetizationStatus==='on'?'on':
      m.eligibleForAdsMonetization===false?'ineligible':
      m.eligibleForAdsMonetization===true&&m.adsMonetizationStatus==='off'?'off':null;
    s.videos[b.id]={...v,privacy,archived:true,broadcastSeenAt:t,monetization,
      checkedAt:privacy==='public'?t:null,...(typeof b.snippet.title==='string'?{title:b.snippet.title.slice(0,100)}:{})};
  }
  async function archiveStep(s,t){
    if(!archiveSupported())return;
    const a=s.archiveScan ||= {cursor:null,nextAt:0,pages:0,checked:0,attempts:0,verifiedEnabled:0,errors:0};
    if(t<a.nextAt)return;
    // Persist the cadence before calls, including across process restarts.
    a.nextAt=t+5*minute;
    await store.saveMonetizationInventory(s);
    try{
      // First pass: up to three read-only pages per cycle. Later full passes
      // refresh at half the evidence TTL, without repeatedly reading page one.
      const scanDue=a.cursor||!a.lastComplete||t-Date.parse(a.lastComplete)>=12*60*minute;
      if(scanDue&&t>=(a.scanRetryAt||0)){
        for(let i=0;i<archiveBatch;i++){
          let page,next;
          try{
            page=await callApi(()=>youtube.completedBroadcastPage(a.cursor));
            next=page.nextPageToken||null;
            if(next&&(typeof next!=='string'||next===a.cursor||(a.tokens||[]).includes(next)))throw Error('Repeated archive cursor');
          }catch(error){
            if(globalStop(error))throw error;
            a.errors++;a.scanFailures=Math.min(5,(a.scanFailures||0)+1);
            a.scanRetryAt=t+Math.min(60,5*2**(a.scanFailures-1))*minute;
            a.scanError=String(error.response?.data?.error?.errors?.[0]?.reason||error.code||'archive_page_failed').slice(0,80);
            // Do not let a failed discovery page block an independently
            // revalidated candidate. Persist before proceeding to activation.
            await store.saveMonetizationInventory(s);break;
          }
          a.scanFailures=0;a.scanRetryAt=0;a.scanError=null;
          a.tokens=next?[...(a.tokens||[]),next]:[];
          for(const b of page.items||[])recordArchive(s,b,t);
          a.pages++;a.checked+=(page.items||[]).length;
          a.cursor=next;a.lastError=null;
          if(!next)a.lastComplete=new Date(t).toISOString();
          // Checkpoint each page before making another API request.
          await store.saveMonetizationInventory(s);
          if(!next)break;
        }
      }
      // Probe known public, unverified uploads directly by broadcast ID.
      // No returned record does NOT establish eligibility or ad status.
      // Classify older inventory rows in one bounded read, without claiming
      // that a nonbroadcast video is ineligible or has monetization disabled.
      if(typeof youtube.monetizationVideoMetadata==='function'&&t>=(a.classifyRetryAt||0)){
        const ids=Object.entries(s.videos).filter(([id,v])=>valid(id)&&v.privacy==='public'&&!v.archived&&!v.contentKind&&
          (!Number.isFinite(v.classifyAt)||t-v.classifyAt>=day)).slice(0,50).map(([id])=>id);
        if(ids.length){
          try{
            const rows=await callApi(()=>youtube.monetizationVideoMetadata(ids)),requested=new Set(ids);
            for(const id of ids)s.videos[id].classifyAt=t;
            for(const row of rows||[]){
              if(!requested.has(row?.id)||row.snippet?.channelId!==target)continue;
              const v=s.videos[row.id],privacy=row.status?.privacyStatus;
              if(['public','private','unlisted'].includes(privacy)){
                v.privacy=privacy;
                if(privacy!=='public'){v.monetization=null;v.checkedAt=null;}
              }
              const kind=contentKind(row);if(kind)v.contentKind=kind;
            }
            a.classifyRetryAt=0;
          }catch(error){
            if(globalStop(error))throw error;
            a.classifyRetryAt=t+60*minute;
          }
          await store.saveMonetizationInventory(s);
        }
      }
      if(typeof youtube.getBroadcastMonetizationBatch==='function'){
        const ids=Object.entries(s.videos).filter(([id,v])=>valid(id)&&v.privacy==='public'&&
          (!Number.isFinite(v.checkedAt)||v.checkedAt>t||t-v.checkedAt>day||!['on','off','ineligible'].includes(v.monetization))&&
          (!Number.isFinite(v.directProbeAt)||v.directProbeAt>t||t-v.directProbeAt>=day)&&
          // A recent authoritative regular-video classification belongs in Studio.
          // Preserve unknown/archived candidates and never infer ad status from type.
          !(v.contentKind==='nonbroadcast'&&!v.archived&&Number.isFinite(v.classifyAt)&&v.classifyAt<=t&&t-v.classifyAt<=day))
          .sort(([,a],[,b])=>{
            const rank=v=>v.archived||['broadcast','completed_broadcast'].includes(v.contentKind)?0:v.contentKind==='nonbroadcast'?2:1;
            return rank(a)-rank(b)||(a.directProbeAt||0)-(b.directProbeAt||0);
          }).slice(0,50).map(([id])=>id);
        if(ids.length&&t>=(a.directRetryAt||0)){
          try{
          const rows=await callApi(()=>youtube.getBroadcastMonetizationBatch(ids));
          const requested=new Set(ids),seen=new Set();
          for(const b of rows||[]){
            if(!requested.has(b?.id)||seen.has(b.id)||b.snippet?.channelId!==target||b.status?.lifeCycleStatus!=='complete')continue;
            seen.add(b.id);recordArchive(s,b,t);
          }
          for(const id of ids){s.videos[id].directProbeAt=t;s.videos[id].directProbeMatched=seen.has(id);}
          a.directProbed=(a.directProbed||0)+ids.length;
          a.directMatches=(a.directMatches||0)+seen.size;
          a.directRetryAt=0;a.directError=null;
          await store.saveMonetizationInventory(s);
          }catch(error){
            if(globalStop(error))throw error;
            a.directRetryAt=t+60*minute;a.directError=String(error.response?.data?.error?.errors?.[0]?.reason||error.code||'direct_lookup_failed').slice(0,80);
            // An unsupported or transient direct lookup must not prevent an
            // already-discovered eligible archive from being processed.
            await store.saveMonetizationInventory(s);
          }
        }
      }
      // At most one archive mutation each worker cycle. Retry held videos no
      // sooner than 24h; no bypass of quota or explicit eligibility.
      const candidate=Object.entries(s.videos).find(([id,v])=>valid(id)&&v.archived&&v.privacy==='public'&&
        v.monetization==='off'&&Number.isFinite(v.checkedAt)&&v.checkedAt<=t&&t-v.checkedAt<=day&&(!v.archiveAttemptAt||t-v.archiveAttemptAt>=day));
      if(!candidate)return;
      const [id,v]=candidate;
      v.archiveAttemptAt=t;a.attempts++;
      await store.saveMonetizationInventory(s);
      const fresh=await callApi(()=>youtube.getBroadcastMonetization(id));
      if(fresh?.id!==id||fresh.snippet?.channelId!==target||fresh.status?.lifeCycleStatus!=='complete'){
        v.monetization=null;v.checkedAt=null;return;
      }
      recordArchive(s,fresh,t);
      if(s.videos[id].privacy!=='public'||s.videos[id].monetization!=='off')return;
      // Keep the evidence unknown during the write/readback window, including
      // if a transport error leaves the actual outcome indeterminate.
      s.videos[id].monetization=null;s.videos[id].checkedAt=null;
      await store.saveMonetizationInventory(s);
      await callApi(()=>youtube.enableArchivedBroadcastAds(fresh,target));
      const verified=await callApi(()=>youtube.getBroadcastMonetization(id));
      if(verified?.id!==id||verified.snippet?.channelId!==target||verified.status?.lifeCycleStatus!=='complete'){
        s.videos[id].monetization=null;s.videos[id].checkedAt=null;
        throw Error('Archived ads readback missing');
      }
      recordArchive(s,verified,t);
      if(s.videos[id].privacy!=='public'||s.videos[id].monetization!=='on')throw Error('Archived ads not confirmed on');
      s.videos[id].enabledAt=t;a.verifiedEnabled++;
    }catch(error){
      a.errors++;a.lastError=String(error.response?.data?.error?.errors?.[0]?.reason||error.code||error.message||'archive_error').slice(0,120);
      if(error.youtubeDataApiQuotaBlock){
        a.nextAt=Math.max(a.nextAt,error.youtubeDataApiQuotaBlock.blockedUntil||0);
        await store.saveMonetizationInventory(s);throw error;
      }
      if(globalStop(error)){await store.saveMonetizationInventory(s);throw error;}
    }finally{await store.saveMonetizationInventory(s);}
  }
  // Persist the attempt before calling the API so restarts do not repeatedly
  // probe an undocumented legacy field. Record capability only, not ad state.
  async function regularCapabilityStep(s,t){
    if(typeof youtube.probeRegularVideoMonetization!=='function')return;
    if(s.regularCapabilityProbe)return;
    const candidate=Object.entries(s.videos).find(([id,v])=>valid(id)&&v.privacy==='public'&&!v.archived&&v.contentKind==='nonbroadcast');
    if(!candidate)return;
    s.regularCapabilityProbe={attemptedAt:new Date(t).toISOString(),state:'attempted',readOnly:true};
    await store.saveMonetizationInventory(s);
    try{
      const response=await callApi(()=>youtube.probeRegularVideoMonetization(candidate[0]));
      const row=(response.items||[]).find(v=>v.id===candidate[0]&&v.snippet?.channelId===target&&v.status?.privacyStatus==='public');
      const present=!!row&&row.monetizationDetails!=null&&typeof row.monetizationDetails==='object';
      Object.assign(s.regularCapabilityProbe,{state:row?(present?'field_returned':'field_absent'):'no_verified_record',
        httpStatus:Number(response.httpStatus)||null,fieldPresent:present});
    }catch(error){
      const status=Number(error.response?.status||error.status||error.response?.data?.error?.code||0);
      const reason=String(error.response?.data?.error?.errors?.[0]?.reason||'request_failed').replace(/[^a-zA-Z0-9_]/g,'').slice(0,80);
      Object.assign(s.regularCapabilityProbe,{state:globalStop(error)?'authorization_or_quota_blocked':status===400?'request_rejected':status===403?'access_denied':'request_failed',httpStatus:status||null,reason});
      if(globalStop(error))throw error;
    }finally{await store.saveMonetizationInventory(s);}
  }
  function begin(s,mode){s.mode=mode;s.cursor=null;s.tokens=[];if(mode==='full')s.cycle++;}
  async function step(channel,broadcasts=[],enabledIds=[]){
    if(running)return;
    if(channel?.id!==target||typeof channel.uploads!=='string'||!channel.uploads)throw Error('Inventory channel mismatch');
    running=true;
    try{
      const s=await load(),t=now(),enabled=new Set(enabledIds);
      for(const b of broadcasts){
        if(!valid(b.id)||b.snippet?.channelId!==target||b.status?.privacyStatus!=='public')continue;
        const m=b.monetizationDetails||{},v=s.videos[b.id]||{};
        const monetization=enabled.has(b.id)||m.adsMonetizationStatus==='on'?'on':m.eligibleForAdsMonetization===false?'ineligible':m.eligibleForAdsMonetization===true&&m.adsMonetizationStatus==='off'?'off':null;
        s.videos[b.id]={...v,privacy:'public',broadcastSeenAt:t,monetization,checkedAt:t,...(typeof b.snippet.title==='string'?{title:b.snippet.title.slice(0,100)}:{}),...(enabled.has(b.id)?{enabledAt:t}:{})};
      }
      if(forceRequested){begin(s,'full');s.nextAt=0;forceRequested=false;}
      if(s.mode==='idle'&&t>=s.nextAt)begin(s,!s.lastComplete||t-Date.parse(s.lastComplete)>=7*day?'full':'head');
      if(s.mode!=='idle'&&t>=s.nextAt){
        try{
          const page=await callApi(()=>youtube.uploadsPage(channel.uploads,s.cursor));
          const ids=[...new Set((page.ids||[]).filter(valid))];
          const previouslyKnown=ids.some(id=>Object.hasOwn(s.videos,id)&&Number.isFinite(s.videos[id].inventorySeenAt));
          const rows=ids.length?await callApi(()=>typeof youtube.monetizationVideoMetadata==='function'?youtube.monetizationVideoMetadata(ids):youtube.videoMetadata(ids)):[];
          const byId=new Map(rows.filter(v=>valid(v.id)&&v.snippet?.channelId===target).map(v=>[v.id,v]));
          // Bloom consumes the same bounded, authorized inventory response.
          // Missing statistics or persistence errors never stop monetization.
          if(typeof store?.recordGrowthSamples==='function'){
            try{
              const requested=new Set(ids);
              const samples=require('./channel-growth-tracking').videoSamples(target,rows.filter(v=>requested.has(v?.id)));
              if(samples.length)await store.recordGrowthSamples(target,samples);
            }catch{/* growth is optional; preserve the existing inventory path */}
          }
          const next=page.nextPageToken||null;
          if(next&&(typeof next!=='string'||next===s.cursor||s.tokens.includes(next)))throw Error('Repeated inventory cursor');
          for(const id of ids){
            const old=s.videos[id]||{},row=byId.get(id);
            const privacy=['public','private','unlisted'].includes(row?.status?.privacyStatus)?row.status.privacyStatus:'unknown';
            s.videos[id]={...old,privacy,inventorySeenAt:t,cycle:s.cycle,...(contentKind(row)?{contentKind:contentKind(row),classifyAt:t}:{}),...(typeof row?.snippet?.title==='string'?{title:row.snippet.title.slice(0,100)}:{})};
            if(privacy!=='public'){s.videos[id].monetization=null;s.videos[id].checkedAt=null;}
          }
          s.lastPageAt=new Date(t).toISOString();s.failures=0;s.error=null;
          if(!next||s.mode==='head'&&previouslyKnown){
            if(s.mode==='full'){
              for(const [id,v] of Object.entries(s.videos))if(v.cycle!==s.cycle&&!(Number.isFinite(v.broadcastSeenAt)&&t-v.broadcastSeenAt<=day))delete s.videos[id];
              s.lastComplete=new Date(t).toISOString();
            }
            s.mode='idle';s.cursor=null;s.tokens=[];s.nextAt=t+15*minute;s.lastSuccess=new Date(t).toISOString();
          }else{s.tokens.push(next);s.cursor=next;s.nextAt=t+5*minute;}
        }catch(error){
          s.failures=Math.min(12,(s.failures||0)+1);
          s.nextAt=Math.max(t+Math.min(360*minute,5*minute*2**(s.failures-1)),error?.youtubeDataApiQuotaBlock?.blockedUntil||0);
          s.error='inventory_page_failed';await store.saveMonetizationInventory(s);
          // Independent archive processing is safe after a local discovery
          // failure; never bypass account authorization or quota pauses.
          if(globalStop(error)||!archiveSupported())throw error;
        }
      }
      await store.saveMonetizationInventory(s);
      await archiveStep(s,t);
      await regularCapabilityStep(s,t);
      return summarize(s);
    }finally{running=false;}
  }
  return {step,requestFullScan(){forceRequested=true;},async status(){return summarize(await load());},async studioQueue(options){return studioQueue(await load(),options);}};
}

module.exports = { createChannelMonetizationInventory };
