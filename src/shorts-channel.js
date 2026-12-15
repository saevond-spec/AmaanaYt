const fs = require('fs');
const {isYouTubeQuotaError}=require('./youtube-quota');
const isDeferred=error=>isYouTubeQuotaError(error)||error?.code==='AMAANA_LOCAL_QUOTA_RESERVE';
const MAIN = 'UC8C-RJ78JgAYHcNzptz2r7w';
const SCOPES = ['https://www.googleapis.com/auth/youtube.upload','https://www.googleapis.com/auth/youtube.readonly'];
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g,'');
function fail(message,status=409){return Object.assign(new Error(message),{status});}
function createShortsChannel({store, clientFactory, serviceFactory, streamFactory=fs.createReadStream}){
  async function authorizationUrl(state){
    return clientFactory().generateAuthUrl({access_type:'offline',prompt:'consent select_account',scope:SCOPES,state});
  }
  async function identity(service){
    const r=await service.channels.list({part:['snippet'],mine:true,fields:'items(id,snippet(title,customUrl))'});
    const items=r.data.items || [];
    if(items.length!==1 || !items[0].id)throw fail('Select exactly one YouTube channel.');
    const c=items[0];
    if(c.id===MAIN)throw fail('Select Saevond Shorts, not the main channel.');
    return {id:c.id,title:c.snippet?.title || '',handle:c.snippet?.customUrl || ''};
  }
  // Serialize grant exchange and verification within this service process.
  let authTail=Promise.resolve();
  function serialAuth(fn){
    const next=authTail.then(fn,fn);
    authTail=next.catch(()=>{});
    return next;
  }
  function exchangeCode(code){return serialAuth(()=>exchangeCodeImpl(code));}
  async function exchangeCodeImpl(code){
    const client=clientFactory();
    const {tokens}=await client.getToken(code);
    if(store.savePendingShortsGrant)await store.savePendingShortsGrant(null);
    try{return await verifyGrant(tokens);}
    catch(error){
      if(!isDeferred(error)||!tokens.refresh_token||!store.savePendingShortsGrant)throw error;
      await store.savePendingShortsGrant({tokens,createdAt:Date.now()});
      return {pending:true};
    }
  }
  async function verifyGrant(tokens){
    const client=clientFactory();
    client.setCredentials(tokens);
    const channel=await identity(serviceFactory(client));
    const old=await store.getShortsConnection();
    if(old?.channel?.id && old.channel.id!==channel.id)throw fail('This is not the previously authorized Shorts channel.');
    if(!old?.channel?.id && ![channel.title,channel.handle].some(x=>norm(x)==='saevondshorts'))throw fail('Choose the Saevond Shorts channel.');
    const refresh_token=tokens.refresh_token || (old?.channel?.id===channel.id ? old.tokens?.refresh_token : null);
    if(!refresh_token)throw fail('Google did not grant offline access. Reconnect and grant permissions.');
    const scope=String(tokens.scope || SCOPES.join(' '));
    if(!SCOPES.every(x=>scope.split(/\s+/).includes(x)))throw fail('Grant the upload and read permissions.');
    await store.saveShortsConnection({channel,tokens:{...tokens,refresh_token,scope}});
    return channel;
  }
  function verifyPending(expectedGrantAt){return serialAuth(()=>verifyPendingImpl(expectedGrantAt));}
  async function verifyPendingImpl(expectedGrantAt){
    const pending=await store.getPendingShortsGrant();
    if(expectedGrantAt!==undefined&&pending?.createdAt!==expectedGrantAt)throw fail('Pending authorization changed; deferred verification stopped.');
    if(!pending?.tokens?.refresh_token)throw fail('No pending Shorts authorization. Connect the channel first.');
    if(Date.now()-pending.createdAt>86400000){await store.savePendingShortsGrant(null);throw fail('Pending authorization expired. Connect again.');}
    try{
      const channel=await verifyGrant(pending.tokens);
      await store.savePendingShortsGrant(null);
      return {connected:true,channel};
    }catch(error){
      // Retain grants on transient transport or database errors; discard only
      // definite identity/permission failures or an explicitly revoked grant.
      if(error?.status===409||error?.response?.data?.error==='invalid_grant')await store.savePendingShortsGrant(null);
      throw error;
    }
  }
  async function status(){
    const c=await store.getShortsConnection();
    const p=store.getPendingShortsGrant ? await store.getPendingShortsGrant() : null;
    return {connected:Boolean(c?.tokens?.refresh_token && c?.channel?.id),channel:c?.channel || null,pendingVerification:Boolean(p?.tokens?.refresh_token && Date.now()-p.createdAt<=86400000)};
  }
  async function verifiedService(expectedId){
    const c=await store.getShortsConnection();
    if(!expectedId || expectedId===MAIN || c?.channel?.id!==expectedId || !c?.tokens?.refresh_token)throw fail('Explicit verified Shorts channel ID required.');
    const client=clientFactory();client.setCredentials(c.tokens);
    const service=serviceFactory(client);
    const channel=await identity(service);
    if(channel.id!==expectedId)throw fail('YouTube channel mismatch; upload stopped.');
    return service;
  }
  async function uploadPrivate({requestId,expectedId,filePath,title,description,madeForKids}){
    if(!/^[a-f0-9-]{36}$/i.test(String(requestId||'')))throw fail('A unique upload request UUID is required.',400);
    if(typeof title!=='string'||!title.trim()||title.length>100||typeof description!=='string'||Buffer.byteLength(description,'utf8')>5000||typeof madeForKids!=='boolean')throw fail('Invalid title, description or audience declaration.',400);
    const service=await verifiedService(expectedId);
    const claimed=await store.claimShortsUpload(requestId,{state:'intent',channelId:expectedId});
    if(!claimed)throw fail('Upload request already exists; reconcile the original receipt instead of retrying.');
    const r=await service.videos.insert({part:['snippet','status'],requestBody:{snippet:{title,description,categoryId:'20'},status:{privacyStatus:'private',selfDeclaredMadeForKids:madeForKids}},media:{body:streamFactory(filePath)}});
    const id=r.data?.id;
    if(!id)throw fail('Upload result uncertain; do not retry.');
    await store.saveShortsUpload(requestId,{state:'uploaded_unverified',channelId:expectedId,videoId:id});
    return verifyUploadReadback(service,requestId,expectedId,id);
  }
  async function verifyUploadReadback(service,requestId,expectedId,id){
    const read=await service.videos.list({part:['snippet','status'],id:[id],fields:'items(id,snippet(channelId),status(privacyStatus))'});
    const v=read.data.items?.[0];
    if(v?.id!==id||v.snippet?.channelId!==expectedId||v.status?.privacyStatus!=='private')throw fail('Upload readback did not verify destination and privacy.');
    const receipt={state:'verified_private',channelId:expectedId,videoId:id};
    await store.saveShortsUpload(requestId,receipt);
    return receipt;
  }
  // Recover a known video ID after an interrupted readback. Never insert a video
  // or search by title. An intent without a video ID needs independent evidence.
  async function reconcileUpload(requestId){
    if(!/^[a-f0-9-]{36}$/i.test(String(requestId||'')))throw fail('Invalid request ID',400);
    const receipt=await store.getShortsUpload(requestId);
    if(!receipt)throw fail('No upload receipt',404);
    if(receipt.state==='verified_private')return receipt;
    if(receipt.state!=='uploaded_unverified'||!receipt.videoId)return {state:'manual_review',reason:'unknown_video_id'};
    const service=await verifiedService(receipt.channelId);
    return verifyUploadReadback(service,requestId,receipt.channelId,receipt.videoId);
  }
  return {authorizationUrl,exchangeCode,status,verifyPending,uploadPrivate,reconcileUpload};
}
module.exports={createShortsChannel};
