'use strict';
// Explicit, bounded single-video operation. No timer, credential storage or public route.
const {publishOne}=require('./ribbon-bluesky-publisher');
const {claimWrite,saveVerifiedReceipt}=require('./ribbon-bluesky-intent-store');
const {outreachCandidates,outreachDraft}=require('./community-outreach');
const {lookupPublicRibbonVideo}=require('./ribbon-public-feed');
const {lookupPublicWatchVideo}=require('./ribbon-public-watch');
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
 // Public mode does not call the YouTube Data API even if its client is supplied.
 const publicMode=process.env.AMAANA_RIBBON_PUBLIC_FEED_ONLY==='true';
 const independent=publicMode&&process.env.AMAANA_RIBBON_INDEPENDENT_PUBLISH==='true';
 const lookup=independent? id=>lookupPublicWatchVideo(id,{fetchImpl}):publicMode? id=>lookupPublicRibbonVideo(id,{fetchImpl}):typeof liveVideoLookup==='function'?liveVideoLookup:youtube? id=>lookupRibbonVideo(youtube,id):null;
 if(!store||!lookup||!/^[A-Za-z0-9_-]{11}$/.test(videoId||''))return held('connection_required');
 // Live owner-channel and privacy lookup is required rather than relying on a stale catalog.
 try{
  const row=await lookup(videoId);
  if(row?.videoId!==videoId)return held('ineligible');
  // Public-only evidence cannot establish instantaneous privacy with API-level certainty.
  // This mode is discovery/readback only until a separate owner-approved policy is implemented.
  if(publicMode&&!independent)return {...held('public_candidate_verified'),videoId,publicEvidence:row.publicEvidence};
  if(independent&&row.publicEvidence!=='public_watch_player_explicitly_listed')return held('public_visibility_unverified');
  const candidate=outreachCandidates([row],now)[0];
  if(!candidate||!outreachDraft(candidate,destination,now))return held('ineligible');
  const reservation=await store.reserveRibbonBlueskyIntent({accountDid:session.did,videoId,enabled:true,ownerApproved:true});
  if(reservation?.state!=='reserved')return held(reservation?.state==='daily_limit'?'daily_limit':'reservation_required');
  const intent=reservation.intent;
  const receipt=await publishOne({row,destination,session,intent,enabled:true,now:independent?Date.now():now,fetchImpl,
    claimWrite:()=>claimWrite({pool:store.pool,intent,enabled:true,ownerApproved:true})});
  if(receipt.publicationVerified!==true)return receipt;
  try{
   const saved=await saveVerifiedReceipt({pool:store.pool,intent,receipt,enabled:true,ownerApproved:true});
   return {...receipt,receiptPersisted:saved};
  }catch{return {...receipt,receiptPersisted:false};}
 }catch{return held('preflight_failed');}
}
module.exports={runRibbonBlueskyOnce,lookupRibbonVideo};
