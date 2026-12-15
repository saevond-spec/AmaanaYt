'use strict';
// Public handle resolution only. Never cache OAuth ownership, mutation or quota decisions.
const TARGET='UC8C-RJ78JgAYHcNzptz2r7w',TTL=5*60*1000;
function createHandleVerifier({resolve,clock=Date.now,ttl=TTL}){
 let cached=null,inFlight=null;
 function mismatch(){return Object.assign(Error('Connected YouTube channel does not match the pinned Saevond channel'),{status:403});}
 async function verify(channelId,handle){
  if(channelId!==TARGET||typeof handle!=='string'||!/^@?[A-Za-z0-9_.-]{3,30}$/.test(handle)||handle.replace(/^@/,'').toLowerCase()!=='saevond')throw mismatch();
  const key=handle.replace(/^@/,'').toLowerCase(),now=clock();
  if(cached?.key===key&&now>=cached.at&&now-cached.at<ttl)return;
  if(inFlight?.key===key)return inFlight.promise;
  const promise=(async()=>{
   const items=await resolve(handle);
   if(!Array.isArray(items)||items.length!==1||items[0]?.id!==TARGET){cached=null;throw mismatch();}
   cached={key,at:clock()};
  })();
  inFlight={key,promise};
  try{await promise;}finally{if(inFlight?.promise===promise)inFlight=null;}
 }
 return {verify};
}
module.exports={TARGET,TTL,createHandleVerifier};
