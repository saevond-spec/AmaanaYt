'use strict';
const norm=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
function planStreamMetadata({channel,stream}){
 if(!stream||!channel||!/^\d+$/.test(String(stream.id||''))||
    !/^\d+$/.test(String(stream.game_id||''))||String(stream.game_id)==='0'||
    String(stream.game_id)!==String(channel.game_id)||!stream.game_name||
    norm(stream.game_name)!==norm(channel.game_name)||typeof channel.title!=='string'||
    channel.title!==stream.title||!Array.isArray(channel.tags))return {};
 const game=String(channel.game_name).trim(),title=channel.title.trim();
 if(!title||!game||!norm(game)||['justchatting','specialevents','talkshowsandpodcasts'].includes(norm(game)))return {};
 const patch={};
 // Only enrich generic titles or normalize whitespace. Never replace a creator's topic.
 const generic=/^(?:live|stream|livestream|gaming|gameplay|playing|chilling|lets play|let's play|live gameplay)(?:[.! ]*)$/i.test(title);
 const enriched=generic&&!norm(title).includes(norm(game))?game+' | '+title:title;
 if(enriched!==channel.title&&Array.from(enriched).length<=140)patch.title=enriched;
 // Only fill an empty tag set; preserve all existing creator tags.
 const tag=game.replace(/[^\p{L}\p{N}]/gu,'');
 if(!channel.tags.length&&/^\p{L}[\p{L}\p{N}]{0,24}$/u.test(tag))patch.tags=[tag];
 return patch;
}
function signature(snapshot){
 const c=snapshot.channel,s=snapshot.stream;
 return JSON.stringify([c?.broadcaster_id,c?.title,c?.tags,c?.game_id,c?.game_name,s?.id,s?.user_id,s?.title,s?.game_id,s?.game_name]);
}
function createStreamMetadataAutopilot({store,twitch,now=Date.now,logger=console}){
 let running=false;
 async function run(){
  if(running)return;
  running=true;
  let state,ownerId,t=now(),stateRead=false,saveInFlight=false;
  try{
   const inventory=await store.getTwitchVodDiscoveryState();
   ownerId=inventory?.ownerId;
   if(!/^\d+$/.test(String(ownerId||''))||inventory.status==='owner_mismatch')return;
   state=await store.getTwitchStreamMetadataState();
   stateRead=true;
   if(state?.ownerId&&state.ownerId!==ownerId)return;
   if(state?.nextAt>t)return;
   const first=await twitch.ownedStreamMetadata(ownerId);
   const id=String(first.stream?.id||'');
   const report=async (status,extra={})=>{
    const record={...state,ownerId,status,checkedAt:t,nextAt:t+15*60000,...extra};
    saveInFlight=true;
    await store.saveTwitchStreamMetadataState(record);
    saveInFlight=false;state=record;
    logger.info?.('Twitch stream metadata autopilot: '+JSON.stringify({status,verifiedUpdates:record.verifiedUpdates||0,live:Boolean(first.stream),...('fields' in extra?{fields:extra.fields}:{})}));
    return record;
   };
   if(String(first.channel?.broadcaster_id)!==ownerId)return report('owner_mismatch');
   if(!first.stream)return report('offline');
   if(String(first.stream.user_id)!==ownerId||String(first.channel?.broadcaster_id)!==ownerId)return report('owner_mismatch');
   if(state?.attemptedStreamId===id)return report('already_attempted');
   const patch=planStreamMetadata(first);
   if(!Object.keys(patch).length)return report('no_safe_change');
   const fresh=await twitch.ownedStreamMetadata(ownerId);
   if(signature(first)!==signature(fresh))return report('concurrent_change');
   // Persist before mutation. Ambiguous writes are never retried automatically.
   await report('write_pending',{attemptedStreamId:id,fields:Object.keys(patch)});
   await twitch.updateOwnedStreamMetadata(ownerId,patch);
   const after=await twitch.ownedStreamMetadata(ownerId);
   const verified=String(after.channel?.broadcaster_id)===ownerId&&String(after.stream?.id||'')===id&&String(after.stream?.user_id||'')===ownerId&&
     Object.entries(patch).every(([key,value])=>key==='tags'?
       Array.isArray(after.channel.tags)&&after.channel.tags.length===value.length&&value.every(v=>after.channel.tags.some(tag=>typeof tag==='string'&&tag.toLowerCase()===v.toLowerCase())):
       after.channel[key]===value);
   return report(verified?'verified_updated':'write_unverified',{verifiedUpdates:(state.verifiedUpdates||0)+(verified?1:0),fields:Object.keys(patch)});
  }catch(error){
   const code=Number(error.status);
   if(stateRead&&!saveInFlight&&ownerId&&(!state?.ownerId||state.ownerId===ownerId)){
    await store.saveTwitchStreamMetadataState({...state,ownerId,status:state?.status==='write_pending'?'write_unverified':'blocked',nextAt:t+60*60000,httpStatus:Number.isInteger(code)&&code>=400&&code<=599?code:null});
   }
   logger.warn?.('Twitch stream metadata autopilot blocked');
  }finally{running=false;}
 }
 return {run,status:()=>store.getTwitchStreamMetadataState()};
}
module.exports={createStreamMetadataAutopilot,planStreamMetadata};
