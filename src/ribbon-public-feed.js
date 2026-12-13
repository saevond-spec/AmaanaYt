'use strict';
// Public Atom feed documented by YouTube; no Data API key, OAuth or quota units.
// Feed inclusion is positive public-listing evidence, not a guarantee of instantaneous visibility.
const {CHANNEL}=require('./community-outreach');
const FEED='https://www.youtube.com/feeds/videos.xml?channel_id='+CHANNEL;
const MAX_BYTES=512*1024;
function decode(s){
 return s.replace(/&(?:amp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-fA-F]{1,6});/g,e=>{
  const named={'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'"};
  if(Object.hasOwn(named,e))return named[e];
  const n=e.startsWith('&#x')?parseInt(e.slice(3,-1),16):Number(e.slice(2,-1));
  return n>0&&n<=0x10ffff&&!(n>=0xd800&&n<=0xdfff)?String.fromCodePoint(n):'';
 });
}
function field(xml,tag){
 const re=new RegExp('<'+tag+'>([^<]*)</'+tag+'>','g'),matches=[...xml.matchAll(re)];
 return matches.length===1?decode(matches[0][1].trim()):null;
}
function parseFeed(xml){
 if(typeof xml!=='string'||Buffer.byteLength(xml)>MAX_BYTES||/<!DOCTYPE|<!ENTITY/i.test(xml)||!/<feed(?:\s|>)/.test(xml)||!/<\/feed>\s*$/.test(xml))return [];
 const before=xml.split('<entry>')[0];
 // YouTube's Atom header can omit the UC prefix; each entry must still match the full pinned ID.
 const header=field(before,'yt:channelId');
 if(header!==CHANNEL&&header!==CHANNEL.slice(2))return [];
 const rows=[],seen=new Set();
 for(const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)){
  const entry=m[1],videoId=field(entry,'yt:videoId'),channelId=field(entry,'yt:channelId'),title=field(entry,'title'),publishedAt=field(entry,'published');
  if(channelId!==CHANNEL||!/^[A-Za-z0-9_-]{11}$/.test(videoId||'')||!title||!Number.isFinite(Date.parse(publishedAt||''))||seen.has(videoId))continue;
  // Public Atom media statistics are optional; missing counters are never zero-filled.
  const statistics=[...entry.matchAll(/<media:statistics\b[^>]*\bviews="(\d{1,15})"[^>]*\/?>/g)];
  const publicViews=statistics.length===1?statistics[0][1]:null;
  seen.add(videoId);rows.push({videoId,source:{channelId,title,publishedAt,privacyStatus:'public'},publicEvidence:'channel_atom_feed',...(publicViews!==null?{publicViews}:{})});
  if(rows.length>=50)break;
 }
 return rows;
}
async function readBounded(response,limit){
 const length=Number(response.headers?.get('content-length')||0);
 if(length>limit||!response.body?.getReader)return null;
 const reader=response.body.getReader();const chunks=[];let bytes=0;
 try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>limit){await reader.cancel();return null;}chunks.push(Buffer.from(value));}return Buffer.concat(chunks).toString('utf8');}
 finally{reader.releaseLock();}
}
async function readPublicFeed({fetchImpl=globalThis.fetch}={}){
 try{
  const response=await fetchImpl(FEED,{method:'GET',redirect:'error',signal:AbortSignal.timeout(8000),headers:{accept:'application/atom+xml, application/xml, text/xml','cache-control':'no-cache'}});
  if(!response.ok||!/(?:application\/(?:atom\+xml|xml)|text\/xml)/i.test(response.headers?.get('content-type')||'')||Number(response.headers?.get('age')||0)>300)return [];
  return parseFeed(await readBounded(response,MAX_BYTES));
 }catch{return [];}
}
// oEmbed is a second availability signal only; an unlisted video may also embed.
// Never use oEmbed by itself or promote a video missing from the current channel feed.
async function lookupPublicRibbonVideo(videoId,{fetchImpl=globalThis.fetch}={}){
 if(!/^[A-Za-z0-9_-]{11}$/.test(videoId||''))return null;
 const row=(await readPublicFeed({fetchImpl})).find(x=>x.videoId===videoId);
 if(!row)return null;
 try{
  const u=new URL('https://www.youtube.com/oembed');
  u.searchParams.set('url','https://www.youtube.com/watch?v='+videoId);u.searchParams.set('format','json');
  const response=await fetchImpl(u.toString(),{method:'GET',redirect:'error',signal:AbortSignal.timeout(8000),headers:{accept:'application/json','cache-control':'no-cache'}});
  if(!response.ok||Number(response.headers?.get('age')||0)>300)return null;
  const body=await readBounded(response,65536);if(!body)return null;
  const data=JSON.parse(body);
  if(data.provider_name!=='YouTube'||data.type!=='video'||data.title!==row.source.title)return null;
  const embed=String(data.html||'').match(/\bsrc="https:\/\/www\.youtube\.com\/embed\/([A-Za-z0-9_-]{11})(?:\?[^"]*)?"/);
  if(embed?.[1]!==videoId)return null;
  return {...row,publicEvidence:'channel_atom_feed_and_oembed'};
 }catch{return null;}
}
module.exports={parseFeed,readPublicFeed,lookupPublicRibbonVideo};
