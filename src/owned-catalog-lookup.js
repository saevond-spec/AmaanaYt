'use strict';
const {createHash}=require('node:crypto');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w';
// Process-local, read-only catalog cache. Never use it for authorization,
// statistics, mutations, or upload destination checks.
function createOwnedCatalogLookup({now=Date.now,ttlMs=60000}={}){
 if(!Number.isSafeInteger(ttlMs)||ttlMs<1||ttlMs>60000)throw Error('Invalid catalog cache TTL');
 let entry=null;
 return async function lookup(credentials,load){
  const refresh=credentials?.refresh_token||'',access=credentials?.access_token||'';
  if(!refresh&&!access)throw Error('YouTube is not connected');
  const key=createHash('sha256').update(JSON.stringify([refresh,access,credentials?.scope||''])).digest('hex');
  const at=now();
  if(entry?.key===key&&(entry.pending||at<entry.expiresAt))return {...await entry.promise};
  const next={key,pending:true,expiresAt:0,promise:null};
  entry=next;
  next.promise=Promise.resolve().then(load).then(rows=>{
   if(!Array.isArray(rows)||rows.length!==1||rows[0]?.id!==CHANNEL||
    typeof rows[0]?.contentDetails?.relatedPlaylists?.uploads!=='string'||
    !/^UU[A-Za-z0-9_-]{22}$/.test(rows[0].contentDetails.relatedPlaylists.uploads))throw Error('Owned catalog identity not verified');
   next.pending=false;next.expiresAt=now()+ttlMs;
   return {id:CHANNEL,uploads:rows[0].contentDetails.relatedPlaylists.uploads};
  }).catch(error=>{if(entry===next)entry=null;throw error;});
  return {...await next.promise};
 };
}
module.exports={createOwnedCatalogLookup,CHANNEL};
