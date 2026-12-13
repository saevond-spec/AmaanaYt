'use strict';
// Startup-only, explicitly enabled account connection check. No publishing or token persistence.
const {openRibbonSession}=require('./ribbon-bluesky-session');
async function probeRibbonConnection({env=process.env,fetchImpl=globalThis.fetch}={}){
 if(env.AMAANA_RIBBON_BLUESKY_AUTH_PROBE!=='true')return {state:'disabled'};
 const result=await openRibbonSession({enabled:true,ownerApproved:true,
  handle:env.AMAANA_RIBBON_BLUESKY_HANDLE,expectedDid:env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID,
  appPassword:(env.AMAANA_RIBBON_BLUESKY_APP_PASSWORD||env.Bluesky),fetchImpl});
 if(result.state!=='connected')return {state:result.state};
 const session=result.session;
 try{
  const response=await fetchImpl(session.origin+'/xrpc/com.atproto.server.getSession',{
   method:'GET',redirect:'error',signal:AbortSignal.timeout(8000),
   headers:{accept:'application/json',authorization:'Bearer '+session.accessToken}});
  if(!response.ok)return {state:response.status===429?'rate_limited':'session_readback_failed'};
  const data=await response.json();
  if(data?.did!==env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID||data?.handle!==env.AMAANA_RIBBON_BLUESKY_HANDLE)
   return {state:'identity_unverified'};
  return {state:'authenticated_verified'};
 }catch{return {state:'session_readback_unavailable'};}
}
module.exports={probeRibbonConnection};
