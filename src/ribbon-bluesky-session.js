'use strict';
// Dedicated credential input; never logs, stores or returns app passwords.
// Only official Bluesky-hosted accounts are supported in this adapter.
const LOGIN='https://bsky.social/xrpc/com.atproto.server.createSession';
async function openRibbonSession({enabled=false,ownerApproved=false,handle,expectedDid,appPassword,fetchImpl=globalThis.fetch}={}){
 if(enabled!==true||ownerApproved!==true||
    typeof handle!=='string'||!(/^[a-z0-9-]+\.bsky\.social$/).test(handle)||
    !/^did:plc:[a-z2-7]{24}$/.test(expectedDid||'')||
    typeof appPassword!=='string'||!(/^[a-z0-9]{4}(?:-[a-z0-9]{4}){3}$/i).test(appPassword))return {state:'authorization_required'};
 try{
  const resp=await fetchImpl(LOGIN,{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
   headers:{'content-type':'application/json',accept:'application/json'},
   body:JSON.stringify({identifier:handle,password:appPassword})});
  if(!resp.ok)return {state:resp.status===429?'rate_limited':'authentication_rejected'};
  const d=await resp.json();
  if(d.did!==expectedDid||d.handle!==handle||d.active===false||d.didDoc?.id!==expectedDid||
     typeof d.accessJwt!=='string'||!d.accessJwt)return {state:'identity_unverified'};
  const pds=d.didDoc?.service?.find(s=>s.id==='#atproto_pds'||s.id===expectedDid+'#atproto_pds');
  const origin=pds?.serviceEndpoint;
  if(pds?.type!=='AtprotoPersonalDataServer'||typeof origin!=='string'||!/^https:\/\/(?:bsky\.social|[a-z0-9-]+\.bsky\.network)$/.test(origin))return {state:'pds_unverified'};
  // Tokens remain in memory and must not be serialized into a receipt or response.
  return {state:'connected',session:{did:d.did,origin,accessToken:d.accessJwt}};
 }catch{return {state:'authentication_unavailable'};}
}
// Read-only identity discovery. Never supplies credentials or changes approved account settings.
async function resolveRibbonIdentity({handle,fetchImpl=globalThis.fetch}={}){
 if(typeof handle!=='string'||!(/^[a-z0-9-]+\.bsky\.social$/).test(handle))return {state:'invalid_handle'};
 try{
  const url=new URL('https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle');
  url.searchParams.set('handle',handle);
  const response=await fetchImpl(url.toString(),{method:'GET',redirect:'error',signal:AbortSignal.timeout(8000),headers:{accept:'application/json'}});
  if(!response.ok)return {state:response.status===429?'rate_limited':'identity_unavailable'};
  const data=await response.json();
  if(!/^did:plc:[a-z2-7]{24}$/.test(data?.did||''))return {state:'identity_unverified'};
  return {state:'identity_resolved',handle,did:data.did};
 }catch{return {state:'identity_unavailable'};}
}
module.exports={openRibbonSession,resolveRibbonIdentity};
