'use strict';
const {authorizationRequest,exchangeSiteCode,validState,SITE_ID}=require('./ribbon-wordpress-oauth');
function createRibbonWordPressRoutes({store,env=process.env,now=Date.now,fetchImpl=globalThis.fetch}={}){
 const unavailable=res=>res.status(503).send('Ribbon WordPress application registration required.');
 const denied=res=>res.status(401).send('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Ribbon owner sign-in</title><main><h1>Owner sign-in required</h1><p>Open the dashboard in this tab, unlock it with your private admin key, then use the Ribbon Gaming section.</p><p><a href="/">Open owner dashboard</a></p></main></html>');
 const clientId=()=>String(env.AMAANA_RIBBON_WORDPRESS_CLIENT_ID||'').trim();
 const configuration=()=>{
  if(env.AMAANA_RIBBON_WORDPRESS_AUTH_ENABLED!=='true')return 'authorization_flag_disabled';
  if(!clientId())return 'client_id_missing';
  if(!/^\d{1,20}$/.test(clientId()))return 'client_id_not_numeric';
  if(!String(env.AMAANA_RIBBON_WORDPRESS_CLIENT_SECRET||'').trim())return 'client_secret_missing';
  return 'ready';
 };
 const ready=()=>configuration()==='ready';
 const saveSession=req=>new Promise((resolve,reject)=>req.session.save(e=>e?reject(e):resolve()));
 async function start(req,res){
  res.set('Cache-Control','no-store');
  if(req.session?.adminAuthenticated!==true)return denied(res);
  if(!ready())return unavailable(res);
  try{
   const grant=authorizationRequest({clientId:clientId(),now:now()});
   req.session.ribbonWordPressGrant=grant.pending;
   await saveSession(req);
   return res.redirect(grant.url);
  }catch{return res.status(503).send('Ribbon WordPress authorization unavailable.');}
 }
 async function callback(req,res){
  res.set('Cache-Control','no-store');
  if(req.session?.adminAuthenticated!==true)return denied(res);
  if(!ready())return unavailable(res);
  const pending=req.session.ribbonWordPressGrant;
  if(!validState(pending,req.query.state,now()))return res.status(400).send('Ribbon WordPress authorization expired or invalid.');
  delete req.session.ribbonWordPressGrant;
  try{
   await saveSession(req);
   const grant=await exchangeSiteCode({clientId:clientId(),clientSecret:env.AMAANA_RIBBON_WORDPRESS_CLIENT_SECRET,code:req.query.code,state:req.query.state,pending,now:now(),fetchImpl});
   if(!grant.connected||grant.siteId!==SITE_ID){
    const allowed=new Set(['state_invalid','authorization_required','token_exchange_failed','site_id_mismatch','site_url_mismatch','token_type_unverified','posts_scope_unverified','token_missing_or_invalid']);
    const reason=allowed.has(grant.reason)?grant.reason:'site_verification_failed';
    console.info(JSON.stringify({event:'amaana_ribbon_wordpress_authorization',state:reason}));
    return res.status(400).send('Ribbon WordPress authorization not verified: '+reason+'.');
   }
   await store.saveRibbonWordPressToken({siteId:SITE_ID,accessToken:grant.accessToken,authorizedAt:new Date(now()).toISOString()});
   return res.redirect('/?ribbon_wordpress=connected');
  }catch{return res.status(503).send('Ribbon WordPress authorization could not be saved.');}
 }
 async function verifyStoredAuthorization(){
  if(!ready())return ({connected:false,state:'configuration_required',reason:configuration()});
  try{
   const saved=await store.getRibbonWordPressToken();
   if(saved?.siteId!==SITE_ID||typeof saved.accessToken!=='string'||!saved.accessToken)return ({connected:false,state:'authorization_required'});
   const url='https://public-api.wordpress.com/wp/v2/sites/'+SITE_ID+'/posts?context=edit&per_page=1&_fields=id,status';
   const probe=await fetchImpl(url,{method:'GET',redirect:'error',signal:AbortSignal.timeout(8000),headers:{Authorization:'Bearer '+saved.accessToken,Accept:'application/json'}});
   if(!probe.ok){
    if(probe.status!==401&&probe.status!==403)return ({connected:false,state:'verification_unavailable'});
    // WordPress.com's native REST API may support a site-scoped posts token
    // where the WP v2 compatibility endpoint rejects it. Never accept public
    // content alone as proof of authorization.
    const alternate=await fetchImpl('https://public-api.wordpress.com/rest/v1.1/sites/'+SITE_ID+'/posts/4?context=edit&fields=ID,site_ID,capabilities',{method:'GET',redirect:'error',signal:AbortSignal.timeout(8000),headers:{Authorization:'Bearer '+saved.accessToken,Accept:'application/json'}});
    const failure=reason=>{
     console.info(JSON.stringify({event:'amaana_ribbon_wordpress_probe',state:reason,wpV2Status:probe.status,restStatus:alternate.status}));
     return ({connected:false,state:reason==='provider_rejected'||reason==='capabilities_missing'?'authorization_rejected':'verification_unavailable',reason,wpV2Status:probe.status,restStatus:alternate.status});
    };
    if(!alternate.ok)return failure(alternate.status===401||alternate.status===403?'provider_rejected':'native_probe_unavailable');
    const post=await alternate.json();
    if(String(post?.site_ID)!==SITE_ID||String(post?.ID)!=='4')return failure('native_site_mismatch');
    if(post.capabilities?.edit_post!==true||post.capabilities?.publish_post!==true)return failure('capabilities_missing');
    console.info(JSON.stringify({event:'amaana_ribbon_wordpress_probe',state:'native_post_capabilities_verified'}));
    return ({connected:true,state:'site_post_read_verified',siteId:SITE_ID,api:'rest/v1.1',postCapabilitiesVerified:true});
   }
   const rows=await probe.json();
   if(!Array.isArray(rows))return ({connected:false,state:'verification_unavailable'});
   return ({connected:true,state:'site_post_read_verified',siteId:SITE_ID});
  }catch{return ({connected:false,state:'verification_unavailable'});}
 }
 async function status(req,res){
  res.set('Cache-Control','no-store');
  if(req.session?.adminAuthenticated!==true)return denied(res);
  return res.json(await verifyStoredAuthorization());
 }
 return {start,callback,status,configuration,verifyStoredAuthorization};
}
module.exports={createRibbonWordPressRoutes};
