'use strict';

function createChannelMonetizationInventory({store,youtube,callApi,now=Date.now}) {
  const target='UC8C-RJ78JgAYHcNzptz2r7w', minute=60_000,day=1440*minute;
  const valid=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{11}$/.test(id);
  const initial=()=>({version:1,channelId:target,mode:'full',cursor:null,cycle:1,tokens:[],videos:{},lastComplete:null,lastPageAt:null,lastSuccess:null,nextAt:0,failures:0,error:null});
  let forceRequested=false,running=false;
  async function load(){
    const s=await store.getMonetizationInventory();
    if(!s)return initial();
    if(s.version!==1||s.channelId!==target||!s.videos||!['full','head','idle'].includes(s.mode))throw Error('Unexpected inventory state');
    return s;
  }
  function summarize(s){
    const t=now(),c={totalDiscovered:0,publicVideos:0,monetized:0,restricted:0,eligibleOff:0,unverified:0,nonpublic:0,visibilityUnknown:0,newlyMonetized:0};
    for(const v of Object.values(s.videos)){
      c.totalDiscovered++;
      if(['private','unlisted'].includes(v.privacy)){c.nonpublic++;continue;}
      if(v.privacy!=='public'){c.visibilityUnknown++;continue;}
      c.publicVideos++;
      if(!Number.isFinite(v.checkedAt)||t-v.checkedAt>day)c.unverified++;
      else if(v.monetization==='on')c.monetized++;
      else if(v.monetization==='ineligible')c.restricted++;
      else if(v.monetization==='off')c.eligibleOff++;
      else c.unverified++;
      if(Number.isFinite(v.enabledAt)&&t-v.enabledAt<=day)c.newlyMonetized++;
    }
    const eligible=c.monetized+c.eligibleOff,complete=!!s.lastComplete&&s.mode!=='full';
    return {...c,coveragePercent:complete&&!c.unverified&&!c.visibilityUnknown&&eligible?100*c.monetized/eligible:null,knownEligibleCoverage:eligible?100*c.monetized/eligible:null,inventoryComplete:complete,lastFullScan:s.lastComplete,lastSuccessfulScan:s.lastSuccess,lastPageAt:s.lastPageAt,phase:s.mode,queued:forceRequested,running,nextAttemptAt:s.nextAt?new Date(s.nextAt).toISOString():null,error:s.error,regularVideoAction:'studio_required',shortsModuleStatus:'unverified'};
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
        s.videos[b.id]={...v,privacy:'public',broadcastSeenAt:t,monetization,checkedAt:t,...(enabled.has(b.id)?{enabledAt:t}:{})};
      }
      if(forceRequested){begin(s,'full');s.nextAt=0;forceRequested=false;}
      if(s.mode==='idle'&&t>=s.nextAt)begin(s,!s.lastComplete||t-Date.parse(s.lastComplete)>=7*day?'full':'head');
      if(s.mode!=='idle'&&t>=s.nextAt){
        try{
          const page=await callApi(()=>youtube.uploadsPage(channel.uploads,s.cursor));
          const ids=[...new Set((page.ids||[]).filter(valid))];
          const previouslyKnown=ids.some(id=>Object.hasOwn(s.videos,id)&&Number.isFinite(s.videos[id].inventorySeenAt));
          const rows=ids.length?await callApi(()=>youtube.videoMetadata(ids)):[];
          const byId=new Map(rows.filter(v=>valid(v.id)&&v.snippet?.channelId===target).map(v=>[v.id,v]));
          const next=page.nextPageToken||null;
          if(next&&(typeof next!=='string'||next===s.cursor||s.tokens.includes(next)))throw Error('Repeated inventory cursor');
          for(const id of ids){
            const old=s.videos[id]||{},row=byId.get(id);
            const privacy=['public','private','unlisted'].includes(row?.status?.privacyStatus)?row.status.privacyStatus:'unknown';
            s.videos[id]={...old,privacy,inventorySeenAt:t,cycle:s.cycle};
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
          s.error='inventory_page_failed';await store.saveMonetizationInventory(s);throw error;
        }
      }
      await store.saveMonetizationInventory(s);return summarize(s);
    }finally{running=false;}
  }
  return {step,requestFullScan(){forceRequested=true;},async status(){return summarize(await load());}};
}

module.exports = { createChannelMonetizationInventory };
