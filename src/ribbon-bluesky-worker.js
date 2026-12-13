'use strict';
// Explicit, bounded single-video operation. No timer, credential storage or public route.
const {publishOne}=require('./ribbon-bluesky-publisher');
const {claimWrite,saveVerifiedReceipt}=require('./ribbon-bluesky-intent-store');
const {outreachCandidates,outreachDraft}=require('./community-outreach');
// Reuse the existing read-only YouTube metadata API; exactly one video lookup.
// No extra OAuth scopes, search queries, video downloads or YouTube writes.
async function lookupRibbonVideo(youtube,videoId){
 if(!/^[A-Za-z0-9_-]{11}$/.test(videoId||'')||typeof youtube?.videoMetadata!=='function')return null;
 const items=await youtube.videoMetadata([videoId]);
 if(!Array.isArray(items)||items.length!==1||items[0]?.id!==videoId)return null;
 const item=items[0];
 return {videoId,source:{channelId:item.snippet?.channelId,privacyStatus:item.status?.privacyStatus,
  title:item.snippet?.title,publishedAt:item.snippet?.publishedAt,description:item.snippet?.description,
  tags:item.snippet?.tags,categoryId:item.snippet?.categoryId}};
}
async function runRibbonBlueskyOnce({store,youtube,liveVideoLookup,videoId,destination,session,enabled=false,now=Date.now(),fetchImpl=globalThis.fetch}={}){
 const held=state=>({state,publicationVerified:false});
 if(enabled!==true||process.env.AMAANA_RIBBON_BLUESKY_ENABLED!=='true'||
    destination?.ownerApproved!==true||destination?.kind!=='owned_channel'||destination?.platform!=='bluesky'||
    destination?.accountDid!==process.env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID||
    session?.did!==destination?.accountDid)return held('not_authorized');
 const lookup=typeof liveVideoLookup==='function'?liveVideoLookup:youtube? id=>lookupRibbonVideo(youtube,id):null;
 if(!store||!lookup||!/^[A-Za-z0-9_-]{11}$/.test(videoId||''))return held('connection_required');
 // Live owner-channel and privacy lookup is required rather than relying on a stale catalog.
 try{
  const row=await lookup(videoId);
  if(row?.videoId!==videoId)return held('ineligible');
  const candidate=outreachCandidates([row],now)[0];
  if(!candidate||!outreachDraft(candidate,destination,now))return held('ineligible');
  const reservation=await store.reserveRibbonBlueskyIntent({accountDid:session.did,videoId,enabled:true,ownerApproved:true});
  if(reservation?.state!=='reserved')return held(reservation?.state==='daily_limit'?'daily_limit':'reservation_required');
  const intent=reservation.intent;
  const receipt=await publishOne({row,destination,session,intent,enabled:true,now,fetchImpl,
    claimWrite:()=>claimWrite({pool:store.pool,intent,enabled:true,ownerApproved:true})});
  if(receipt.publicationVerified!==true)return receipt;
  try{
   const saved=await saveVerifiedReceipt({pool:store.pool,intent,receipt,enabled:true,ownerApproved:true});
   return {...receipt,receiptPersisted:saved};
  }catch{return {...receipt,receiptPersisted:false};}
 }catch{return held('preflight_failed');}
}
module.exports={runRibbonBlueskyOnce,lookupRibbonVideo};
