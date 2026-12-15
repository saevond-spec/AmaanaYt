'use strict';
const {createHash}=require('node:crypto');
const MAX=128*1024*1024,BLOCK=4*1024*1024;
function createContentHasher(){
 const total=createHash('sha256');let block=createHash('sha256'),size=0,bytes=0,done=false;
 return {
  update(chunk){
   if(done||!(chunk instanceof Uint8Array))throw Error('Invalid content chunk');
   bytes+=chunk.byteLength;if(bytes>MAX)throw Error('Media size exceeds limit');
   for(let i=0;i<chunk.byteLength;){
    const n=Math.min(BLOCK-size,chunk.byteLength-i);block.update(chunk.subarray(i,i+n));size+=n;i+=n;
    if(size===BLOCK){total.update(block.digest());block=createHash('sha256');size=0;}
   }
  },
  finish(){
   if(done)throw Error('Hash finalized');done=true;
   if(size)total.update(block.digest());
   return {bytes,contentHash:total.digest('hex')};
  }
 };
}
async function verifyCloudOriginal({candidate,bearer,fetcher=fetch,onChunk}){
 const c=candidate;
 if(!/^[A-Za-z0-9_-]{11}$/.test(c?.videoId||'')||!/^id:[A-Za-z0-9_-]+$/.test(c.fileId||'')||typeof c.revision!=='string'||!c.revision||!/^[a-f0-9]{64}$/.test(c.contentHash||'')||!Number.isSafeInteger(c.bytes)||c.bytes<=0||c.bytes>MAX||typeof bearer!=='string'||!bearer)throw Error('Invalid candidate');
 if(c.sourceFolder!==undefined&&c.sourceFolder!=='app_root')throw Error('Invalid candidate folder');
 const path=(c.sourceFolder==='app_root'?'':'/Originals')+'/'+c.videoId+'.mp4';
 const res=await fetcher('https://content.dropboxapi.com/2/files/download',{method:'POST',redirect:'error',signal:AbortSignal.timeout(120000),headers:{Authorization:'Bearer '+bearer,'Dropbox-API-Arg':JSON.stringify({path})}});
 try{
  if(res.status!==200||!res.body)throw Error('Media unavailable');
  const m=JSON.parse(res.headers.get('Dropbox-API-Result')||'null');
  if(m?.id!==c.fileId||m.rev!==c.revision||m.size!==c.bytes||m.content_hash!==c.contentHash||m.name!==c.videoId+'.mp4'||m.path_lower!==path.toLowerCase())throw Error('Media metadata changed');
  const h=createContentHasher();let received=0;
  for await(const chunk of res.body){
   received+=chunk.byteLength;if(received>c.bytes)throw Error('Unexpected media length');
   h.update(chunk);
   if(onChunk)await onChunk(chunk);
  }
  const result=h.finish();
  if(result.bytes!==c.bytes||result.contentHash!==c.contentHash)throw Error('Media integrity mismatch');
  return {videoId:c.videoId,revision:c.revision,bytes:result.bytes,contentHash:result.contentHash,storageBytesVerified:true,youtubeSourceIdentityVerified:false,publication:false};
 }finally{
  if(res.body&&!res.body.locked)await res.body.cancel().catch(()=>{});
 }
}
module.exports={createContentHasher,verifyCloudOriginal};
