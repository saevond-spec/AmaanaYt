'use strict';
const {createHash}=require('node:crypto');
const MAX_BYTES=512*1024;
const DAY=86400000;
const SOURCES=Object.freeze([
 {name:'bluesky',url:'https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=saevond&sort=latest&limit=25'},
 {name:'reddit',url:'https://www.reddit.com/search.json?q=saevond&sort=new&limit=25&raw_json=1'}
]);
const exact=/(?:^|[^a-z0-9_])@?saevond(?:$|[^a-z0-9_])/i;
const gaming=/\b(?:gaming|gamer|gameplay|arc raiders|naraka|twitch|youtube|livestream|gta|streamer|shorts)\b/i;
function signal(text){
 if(/\b(?:impersonat(?:e|es|ing|ion)|fake account|scam)\b/i.test(text))return 'identity_claim_review';
 if(/\b(?:harass(?:ment|ing)?|threat(?:s|ened)?)\b/i.test(text))return 'safety_claim_review';
 if(/\b(?:collab|collaboration|partner(?:ship)?|sponsor(?:ship)?)\b/i.test(text))return 'opportunity_review';
 if(/\b(?:love|great|amazing|awesome|excellent|impressive|respect)\b/i.test(text))return 'positive_signal';
 if(/\b(?:bad|poor|disappointing|boring|terrible|criticism|complaint)\b/i.test(text))return 'critical_signal';
 return 'mention_review';
}
function extract(name,data,now){
 const rows=name==='bluesky'?data?.posts:data?.data?.children?.map(x=>x?.data);
 if(!Array.isArray(rows))throw Error('Unexpected response');
 const out=[];
 for(const row of rows.slice(0,25)){
  let text,url,date;
  if(name==='bluesky'){
   text=row?.record?.text;date=row?.record?.createdAt;
   const m=String(row?.uri||'').match(/^at:\/\/(did:[a-z0-9:._%-]+)\/app\.bsky\.feed\.post\/([a-zA-Z0-9_-]+)$/);
   if(m)url='https://bsky.app/profile/'+m[1]+'/post/'+m[2];
  }else{
   text=[row?.title,row?.selftext].filter(x=>typeof x==='string').join(' ');
   date=Number.isFinite(row?.created_utc)?new Date(row.created_utc*1000).toISOString():null;
   if(/^\/r\/[a-zA-Z0-9_]+\/comments\/[a-zA-Z0-9]+\//.test(row?.permalink||''))url='https://www.reddit.com'+row.permalink.split('?')[0];
  }
  const at=Date.parse(date||'');
  if(typeof text!=='string'||!url||!exact.test(text)||!gaming.test(text)||!Number.isFinite(at)||at>now+60000||now-at>30*DAY)continue;
  // Do not retain user biographies, author names, handles, or raw comments.
  const id=createHash('sha256').update(url).digest('hex');
  out.push({id,source:name,url,date:new Date(at).toISOString(),signal:signal(text),identity:'possible_gaming_creator_match',confidence:'unverified_keyword_signal'});
 }
 return out;
}
async function readSource(source,fetcher,now){
 const response=await fetcher(source.url,{redirect:'error',signal:AbortSignal.timeout(12000),headers:{accept:'application/json','user-agent':'AmaanaYT-Sentinel/1.0 public creator mention monitor'}});
 if(!response.ok)return {state:'unavailable',httpStatus:response.status,items:[]};
 if(!response.body)throw Error('Missing body');
 const reader=response.body.getReader();let total=0;const chunks=[];
 try{for(;;){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>MAX_BYTES)throw Error('Response too large');chunks.push(Buffer.from(value));}}finally{await reader.cancel().catch(()=>{});}
 const items=extract(source.name,JSON.parse(Buffer.concat(chunks).toString('utf8')),now);
 return {state:'observed',items};
}
function createSentinel({store,fetcher=globalThis.fetch,clock=Date.now,logger=console}){
 let busy=false,next=0;
 async function run(){
  const now=clock();
  if(busy||now<next)return {state:'not_due'};
  busy=true;next=now+3600000;
  try{
   const day=new Date(now).toISOString().slice(0,10);
   if(!await store.claimSentinelDay(day))return {state:'already_checked'};
   next=now+DAY;
   const previous=await store.getSentinelReport();
   const seen=new Set(Array.isArray(previous?.seen)?previous.seen:[]);
   const sources=[],mentions=[];
   for(const source of SOURCES){
    try{const result=await readSource(source,fetcher,now);sources.push({source:source.name,state:result.state,httpStatus:result.httpStatus??null,matches:result.state==='observed'?result.items.length:null});for(const item of result.items){if(!seen.has(item.id)){mentions.push(item);seen.add(item.id);}}}
    catch{sources.push({source:source.name,state:'unavailable',httpStatus:null,matches:null});}
   }
   const report={name:'Sentinel',checkedAt:new Date(now).toISOString(),sources,newMentions:mentions.slice(0,50),seen:[...seen].slice(-500),coverage:'limited_public_search',classification:'keyword_signals_not_verified_claims',automaticContact:false,automaticPosting:false};
   await store.saveSentinelReport(report);
   logger.info?.(JSON.stringify({event:'amaana_sentinel_reputation',checkedAt:report.checkedAt,sources,newMentions:mentions.length,coverage:report.coverage}));
   return {state:'checked',newMentions:mentions.length};
  }catch{logger.warn?.('Amaana Sentinel check unavailable');return {state:'unavailable'};}
  finally{busy=false;}
 }
 return {run,status:async()=>{const r=await store.getSentinelReport();if(!r)return {name:'Sentinel',state:'awaiting_first_check',coverage:'unverified'};const {seen,...report}=r;return report;}};
}
module.exports={createSentinel,extract,signal};
