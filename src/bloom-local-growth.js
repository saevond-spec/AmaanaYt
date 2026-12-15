'use strict';
const {CHANNEL}=require('./channel-growth-tracking');
function createBloom({store,clock=Date.now,logger=console}){
 let busy=false,next=0;
 async function run(){
  const now=clock();if(busy||now<next)return {state:'not_due'};
  busy=true;next=now+3600000;
  try{
   // Avoid competing for a saturated pool. Retry on the next existing tick.
   const pool=store.pool;
   if(pool&&(!Number.isInteger(pool.waitingCount)||pool.waitingCount>0||
      (pool.totalCount>0&&pool.idleCount===0))){next=now+300000;return {state:'storage_busy'};}
   const hour=new Date(now).toISOString().slice(0,13);
   if(!await store.claimBloomHour(hour))return {state:'already_checked'};
   const growth=await store.growthTrackingCoverage(CHANNEL);
   const state=growth.channel||growth.freshPublicVideoSamples>0?'cached_evidence_observed':'no_fresh_cached_evidence';
   const report={name:'Bloom',state,checkedAt:new Date(now).toISOString(),growth,
    dataApiCalls:0,analyticsApiCalls:0,automaticPublication:false,liveRefresh:false,attributionVerified:false};
   await store.saveBloomReport(report);
   logger.info?.(JSON.stringify({event:'amaana_bloom_local_growth',state,checkedAt:report.checkedAt,freshPublicVideoSamples:growth.freshPublicVideoSamples,comparablePublicVideoSamples:growth.comparablePublicVideoSamples}));
   return {state};
  }catch{logger.warn?.('Amaana Bloom local growth unavailable');return {state:'unavailable'};}
  finally{busy=false;}
 }
 return {run,status:async()=>await store.getBloomReport()||{name:'Bloom',state:'awaiting_first_check',automaticPublication:false}};
}
module.exports={createBloom};
