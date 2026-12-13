'use strict';
// Restrict credentials and tokens to HTTPS origins operated by Bluesky.
// Current regional PDS names use <host>.<region>.host.bsky.network.
function approvedHost(origin){
 if(typeof origin!=='string')return false;
 try{
  const u=new URL(origin);
  return u.origin===origin&&u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&
   (u.hostname==='bsky.social'||/^[a-z0-9-]+\.bsky\.network$/.test(u.hostname)||
    /^[a-z0-9-]+\.[a-z0-9-]+\.host\.bsky\.network$/.test(u.hostname));
 }catch{return false;}
}
module.exports={approvedHost};
