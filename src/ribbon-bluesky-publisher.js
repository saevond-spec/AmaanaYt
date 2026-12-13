'use strict';
// Ribbon: opt-in, single-video publishing to the owner's own Bluesky profile.
// No scheduler, replies, mentions, bulk publishing or automatic authorization.
const {outreachCandidates,outreachDraft}=require('./community-outreach');
const COLLECTION='app.bsky.feed.post';
const PUBLIC='https://public.api.bsky.app';
const result=(state,extra={})=>({state,publicationVerified:false,...extra});
const {approvedHost}=require('./ribbon-bluesky-host');
async function publishOne({row,destination,session,intent,claimWrite,enabled=false,fetchImpl=globalThis.fetch,now=Date.now()}={}){
 if(enabled!==true||destination?.kind!=='owned_channel'||destination?.platform!=='bluesky'||
    destination?.ownerApproved!==true||destination?.creatorLinksAllowed!==true||
    !/^did:plc:[a-z2-7]{24}$/.test(destination?.accountDid||'')||
    destination?.rulesUrl!=='https://bsky.social/about/support/community-guidelines')return result('not_authorized');
 if(!session||session.did!==destination.accountDid||!approvedHost(session.origin)||
    typeof session.accessToken!=='string'||!session.accessToken||typeof fetchImpl!=='function')return result('connection_required');
 const candidate=outreachCandidates([row||{}],now)[0];
 const draft=candidate&&outreachDraft(candidate,destination,now);
 if(!draft)return result('ineligible');
 // Caller must load the same durable, unique publication intent before every attempt.
 if(!intent||intent.videoId!==candidate.videoId||intent.accountDid!==session.did||!(/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/).test(intent.rkey||'')||!Number.isFinite(Date.parse(intent.createdAt||''))||Date.parse(intent.createdAt)>now)return result('durable_intent_required');
 const repo=session.did,rkey=intent.rkey,uri='at://'+repo+'/'+COLLECTION+'/'+rkey;
 const link=candidate.url;
 // Only tags derived from the confidently identified game; no unrelated trend tags.
 const gameTag=candidate.game==='Grand Theft Auto VI'?'GTA6':candidate.game.replace(/[^A-Za-z0-9]/g,'').slice(0,40);
 const tags=[...new Set([gameTag,'Gaming'].filter(Boolean))];
 let prefix='My '+candidate.game+' gameplay: '+candidate.title+'\n';
 const tagFacets=[];
 for(const tag of tags){
  const start=Buffer.byteLength(prefix);
  prefix+='#'+tag;
  tagFacets.push({index:{byteStart:start,byteEnd:Buffer.byteLength(prefix)},features:[{$type:'app.bsky.richtext.facet#tag',tag}]});
  prefix+=' ';
 }
 prefix=prefix.trimEnd()+'\n';
 const text=prefix+link;
 if([...text].length>300||Buffer.byteLength(text)>3000)return result('text_too_long');
 const record={$type:COLLECTION,text,createdAt:new Date(Date.parse(intent.createdAt)).toISOString(),langs:['en'],
  facets:[...tagFacets,{index:{byteStart:Buffer.byteLength(prefix),byteEnd:Buffer.byteLength(text)},
   features:[{$type:'app.bsky.richtext.facet#link',uri:link}]}]};
 async function call(origin,method,query,body,auth){
  const u=new URL('/xrpc/'+method,origin);
  for(const [k,v] of Object.entries(query||{}))u.searchParams.set(k,v);
  const headers={accept:'application/json'};
  if(auth)headers.authorization='Bearer '+session.accessToken;
  if(body)headers['content-type']='application/json';
  const resp=await fetchImpl(u.toString(),{method:body?'POST':'GET',headers,
    ...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(8000)});
  let data;try{data=await resp.json()}catch{data={}}
  return {ok:resp.ok,status:resp.status,data};
 }
 function matching(value){
  return value?.$type===COLLECTION&&value.text===text&&
    value.facets?.some(f=>f.index?.byteStart===Buffer.byteLength(prefix)&&
    f.index?.byteEnd===Buffer.byteLength(text)&&f.features?.some(x=>x.$type==='app.bsky.richtext.facet#link'&&x.uri===link));
 }
 let writeAttempted=false;
 try{
  const identity=await call(session.origin,'com.atproto.server.getSession',null,null,true);
  if(!identity.ok||identity.data.did!==repo)return result('identity_unverified');
  const old=await call(session.origin,'com.atproto.repo.getRecord',{repo,collection:COLLECTION,rkey},null,true);
  let cid;
  if(old.ok){
   if(old.data.uri!==uri||!matching(old.data.value)||typeof old.data.cid!=='string'||!old.data.cid)return result('record_conflict');
   cid=old.data.cid;
  }else{
   if(old.status!==400||old.data.error!=='RecordNotFound')return result('preflight_failed');
   if(typeof claimWrite!=='function'||await claimWrite(intent)!==true)return result('write_grant_required',{uri});
   writeAttempted=true;
   const created=await call(session.origin,'com.atproto.repo.createRecord',null,{repo,collection:COLLECTION,rkey,record,validate:true},true);
   if(!created.ok||created.data.uri!==uri||typeof created.data.cid!=='string'||!created.data.cid)return result('write_unverified',{uri});
   cid=created.data.cid;
  }
  const receipt=await call(PUBLIC,'app.bsky.feed.getPosts',{uris:uri},null,false);
  const p=receipt.data.posts?.find(x=>x.uri===uri&&x.cid===cid&&x.author?.did===repo&&matching(x.record));
  if(!receipt.ok||!p)return result('public_verification_pending',{uri,cid});
  return {state:'public_verified',publicationVerified:true,uri,cid,permalink:'https://bsky.app/profile/'+repo+'/post/'+rkey,existing:old.ok};
 }catch{return result(writeAttempted?'write_unverified':'connection_or_verification_failed',{uri});}
}
module.exports={publishOne};
