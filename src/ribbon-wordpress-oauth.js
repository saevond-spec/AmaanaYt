'use strict';
// Site-scoped OAuth preparation. No credentials, routes or publishing on import.
const crypto=require('node:crypto');
const SITE_ID='259753126';
const SITE_ORIGIN='https://ribbongaming.wordpress.com';
const API='https://public-api.wordpress.com';
const CALLBACK='https://amaana-yt.onrender.com/oauth/ribbon/wordpress/callback';
const STATE_TTL=10*60*1000;
function authorizationRequest({clientId,now=Date.now()}={}){
 if(!/^\d{1,20}$/.test(String(clientId||'')))throw Error('WordPress client registration required');
 const state=crypto.randomBytes(32).toString('hex');
 const url=new URL('/oauth2/authorize',API);
 for(const [k,v] of Object.entries({client_id:String(clientId),redirect_uri:CALLBACK,response_type:'code',blog:SITE_ID,scope:'posts',state}))url.searchParams.set(k,v);
 return {url:url.toString(),pending:{state,issuedAt:now}};
}
function validState(pending,state,now=Date.now()){
 if(!/^[a-f0-9]{64}$/.test(pending?.state||'')||typeof state!=='string'||!/^[a-f0-9]{64}$/.test(state)||!Number.isFinite(pending.issuedAt)||pending.issuedAt>now||now-pending.issuedAt>STATE_TTL)return false;
 return crypto.timingSafeEqual(Buffer.from(pending.state),Buffer.from(state));
}
async function exchangeSiteCode({clientId,clientSecret,code,state,pending,now=Date.now(),fetchImpl=globalThis.fetch}={}){
 const fail=reason=>({connected:false,reason});
 if(!validState(pending,state,now))return fail('state_invalid');
 if(!/^\d{1,20}$/.test(String(clientId||''))||typeof clientSecret!=='string'||!clientSecret||typeof code!=='string'||!code||code.length>2048)return fail('authorization_required');
 try{
  const response=await fetchImpl(API+'/oauth2/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},body:new URLSearchParams({client_id:String(clientId),client_secret:clientSecret,code,grant_type:'authorization_code',redirect_uri:CALLBACK})});
  if(!response.ok)return fail('token_exchange_failed');
  const data=await response.json();
  const scopes=String(data.scope||'').split(/\s+/).filter(Boolean);
  if(String(data.blog_id)!==SITE_ID)return fail('site_id_mismatch');
  // WordPress may report its canonical site URL using HTTP. This is metadata only.
  // Never send credentials to this URL; all requests use the pinned HTTPS API.
  const siteUrl=String(data.blog_url||'').replace(/\/$/,'');
  if(siteUrl!==SITE_ORIGIN&&siteUrl!==SITE_ORIGIN.replace(/^https:/,'http:'))return fail('site_url_mismatch');
  if(String(data.token_type||'').toLowerCase()!=='bearer')return fail('token_type_unverified');
  if(scopes.length!==1||scopes[0]!=='posts')return fail('posts_scope_unverified');
  if(typeof data.access_token!=='string'||!data.access_token||data.access_token.length>8192)return fail('token_missing_or_invalid');
  // Caller must store the token in a dedicated encrypted vault and never log this result.
  return {connected:true,siteId:SITE_ID,accessToken:data.access_token};
 }catch{return fail('token_exchange_failed');}
}
module.exports={SITE_ID,SITE_ORIGIN,CALLBACK,authorizationRequest,validState,exchangeSiteCode};
