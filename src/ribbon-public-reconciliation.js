'use strict';
// Reconcile a previously granted write. No credentials, no POST, no new reservation.
const {CHANNEL}=require('./community-outreach');
const {saveVerifiedReceipt}=require('./ribbon-bluesky-intent-store');
async function reconcileRibbonPublicPost({pool,accountDid,fetchImpl=globalThis.fetch}={}){
 const held=state=>({state,publicationVerified:false});
 if(!/^did:plc:[a-z2-7]{24}$/.test(accountDid||''))return held('not_authorized');
 const q=await pool.query("SELECT video_id,account_did,rkey,created_at FROM amaana_ribbon_bluesky_intents WHERE channel_id=$1 AND account_did=$2 AND write_attempted_at IS NOT NULL AND verified_at IS NULL ORDER BY write_attempted_at DESC LIMIT 1",[CHANNEL,accountDid]);
 const r=q.rows[0];
 if(!r)return held('no_pending_public_receipt');
 if(r.account_did!==accountDid||!/^[A-Za-z0-9_-]{11}$/.test(r.video_id||'')||!/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/.test(r.rkey||'')||!Number.isFinite(Date.parse(r.created_at)))return held('invalid_pending_intent');
 const intent={videoId:r.video_id,accountDid,rkey:r.rkey,createdAt:new Date(r.created_at).toISOString()};
 const uri='at://'+accountDid+'/app.bsky.feed.post/'+intent.rkey,link='https://www.youtube.com/watch?v='+intent.videoId;
 try{
  const url=new URL('https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts');
  url.searchParams.set('uris',uri);
  const resp=await fetchImpl(url.toString(),{method:'GET',redirect:'error',signal:AbortSignal.timeout(8000),headers:{accept:'application/json','cache-control':'no-cache'}});
  if(!resp.ok)return held('public_verification_pending');
  const body=await resp.json();
  const p=Array.isArray(body.posts)?body.posts.find(x=>x.uri===uri&&x.author?.did===accountDid):null;
  const v=p?.record;
  if(!p||typeof p.cid!=='string'||!p.cid||p.cid.length>200||v?.$type!=='app.bsky.feed.post'||Date.parse(v.createdAt)!==Date.parse(intent.createdAt)||typeof v.text!=='string'||!v.text.startsWith('My ')||!v.text.endsWith('\n'+link)||[...v.text].length>300)return held('public_verification_pending');
  const start=Buffer.byteLength(v.text.slice(0,-link.length)),end=Buffer.byteLength(v.text);
  if(!Array.isArray(v.facets)||!v.facets.some(f=>f.index?.byteStart===start&&f.index?.byteEnd===end&&Array.isArray(f.features)&&f.features.some(x=>x.$type==='app.bsky.richtext.facet#link'&&x.uri===link)))return held('public_verification_pending');
  const receipt={state:'public_verified',publicationVerified:true,uri,cid:p.cid,permalink:'https://bsky.app/profile/'+accountDid+'/post/'+intent.rkey};
  let saved=false;try{saved=await saveVerifiedReceipt({pool,intent,receipt,enabled:true,ownerApproved:true});}catch{}
  return {...receipt,receiptPersisted:saved};
 }catch{return held('public_verification_pending');}
}
module.exports={reconcileRibbonPublicPost};
