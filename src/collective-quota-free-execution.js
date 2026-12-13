'use strict';
// Existing collective cadence, bounded local work. No YouTube Data API client or credentials.
const {CHANNEL,readPublicFeed}=(()=>({...require('./community-outreach'),...require('./ribbon-public-feed')}))();
const {gameForTitle}=require('./game-playlist-policy');
const INTERVAL=6*3600000;
function createQuotaFreeExecution({store,clock=Date.now,fetchImpl=globalThis.fetch}={}){
 let nextAt=0,inFlight=null;
 async function execute(){
  const report={bloom:{state:'unavailable'},grove:{state:'unavailable'},youtubeDataApiCalls:0};
  try{
   const rows=await readPublicFeed({fetchImpl});
   const samples=rows.filter(r=>r.source?.channelId===CHANNEL&&r.source.privacyStatus==='public'&&/^\d{1,15}$/.test(r.publicViews||''))
    .map(r=>({subjectId:r.videoId,views:r.publicViews,subscribers:null,publicVideos:null}));
   const saved=samples.length?await store.recordGrowthSamples(CHANNEL,samples):0;
   report.bloom={state:!rows.length?'public_feed_unavailable':!samples.length?'counters_unavailable':'sampled',publicListings:rows.length,countersObserved:samples.length,samplesSaved:saved};
  }catch{report.bloom={state:'read_or_storage_failed'};}
  try{
   const rows=await store.listRecognizedGamePlaylistCandidates(50,'public',CHANNEL);
   const groups=new Map(),seen=new Set();
   for(const row of rows){
    if(row.source?.channelId!==CHANNEL||row.source.privacyStatus!=='public'||!/^[A-Za-z0-9_-]{11}$/.test(row.videoId||'')||seen.has(row.videoId))continue;
    const game=gameForTitle(row.source.title);if(!game)continue;
    seen.add(row.videoId);groups.set(game,(groups.get(game)||0)+1);
   }
   report.grove={state:'local_queue_reviewed',eligibleBatch:seen.size,gameCounts:Object.fromEntries(groups),playlistWrites:0,scope:'bounded_cached_public_batch'};
  }catch{report.grove={state:'local_queue_unavailable'};}
  return report;
 }
 function run(){
  if(inFlight)return inFlight;
  if(clock()<nextAt)return Promise.resolve(null);
  nextAt=clock()+INTERVAL;
  inFlight=execute().finally(()=>{inFlight=null;});
  return inFlight;
 }
 return {run};
}
module.exports={createQuotaFreeExecution};
