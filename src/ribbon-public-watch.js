'use strict';
// Read only an ordinary public watch page; never log HTML, bypass access controls,
// use cookies, download media, or call the YouTube Data API.
const {CHANNEL}=require('./community-outreach');
const MAX=2*1024*1024;
function parsePlayer(html,videoId){
 if(typeof html!=='string'||Buffer.byteLength(html)>MAX)return null;
 const marker=html.match(/(?:\bvar\s+)?ytInitialPlayerResponse\s*=\s*\{/);
 if(!marker)return null;
 const start=marker.index+marker[0].length-1;
 let depth=0,quoted=false,escaped=false,end=-1;
 for(let i=start;i<html.length;i++){
  const c=html[i];
  if(quoted){if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"')quoted=false;continue;}
  if(c==='"')quoted=true;else if(c==='{')depth++;else if(c==='}'&&--depth===0){end=i+1;break;}
 }
 if(end<0)return null;
 try{
  const p=JSON.parse(html.slice(start,end)),d=p.videoDetails,m=p.microformat?.playerMicroformatRenderer;
  if(p.playabilityStatus?.status!=='OK'||d?.videoId!==videoId||d.channelId!==CHANNEL||
     d.isPrivate===true||d.isUnpluggedCorpus===true||m?.isUnlisted!==false||m.externalChannelId!==CHANNEL||
     typeof d.title!=='string'||!d.title.trim()||!Number.isFinite(Date.parse(m.publishDate||'')))return null;
  return {videoId,source:{channelId:CHANNEL,privacyStatus:'public',title:d.title,publishedAt:m.publishDate,description:d.shortDescription},publicEvidence:'public_watch_player_explicitly_listed'};
 }catch{return null;}
}
async function lookupPublicWatchVideo(videoId,{fetchImpl=globalThis.fetch}={}){
 if(!/^[A-Za-z0-9_-]{11}$/.test(videoId||''))return null;
 try{
  const res=await fetchImpl('https://www.youtube.com/watch?v='+videoId,{method:'GET',redirect:'error',signal:AbortSignal.timeout(10000),headers:{accept:'text/html','cache-control':'no-cache'}});
  if(!res.ok||!/^text\/html\b/i.test(res.headers?.get('content-type')||'')||Number(res.headers?.get('age')||0)>300||
     Number(res.headers?.get('content-length')||0)>MAX||!res.body?.getReader)return null;
  const reader=res.body.getReader(),chunks=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX){await reader.cancel();return null;}chunks.push(Buffer.from(value));}}
  finally{reader.releaseLock();}
  return parsePlayer(Buffer.concat(chunks).toString('utf8'),videoId);
 }catch{return null;}
}
module.exports={parsePlayer,lookupPublicWatchVideo};
