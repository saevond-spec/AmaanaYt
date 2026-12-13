'use strict';
const {CHANNEL,outreachCandidates}=require('./community-outreach');
const {readPublicFeed}=require('./ribbon-public-feed');
const {openRibbonSession}=require('./ribbon-bluesky-session');
const {runRibbonBlueskyOnce}=require('./ribbon-bluesky-worker');
const {reconcileRibbonPublicPost}=require('./ribbon-public-reconciliation');
const RULES='https://bsky.social/about/support/community-guidelines';
async function independentRibbonCycle({store,env=process.env,now=Date.now(),fetchImpl=globalThis.fetch}={}){
 const held=state=>({state,publicationVerified:false});
 if(env.AMAANA_RIBBON_BLUESKY_ENABLED!=='true'||env.AMAANA_RIBBON_PUBLIC_FEED_ONLY!=='true'||env.AMAANA_RIBBON_INDEPENDENT_PUBLISH!=='true')return held('disabled');
 const did=env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID,checked=Date.parse(env.AMAANA_RIBBON_RULES_CHECKED_AT||'');
 if(!/^did:plc:[a-z2-7]{24}$/.test(did||'')||!(env.AMAANA_RIBBON_BLUESKY_APP_PASSWORD||env.Bluesky)||!env.AMAANA_RIBBON_BLUESKY_HANDLE)return held('credentials_required');
 try{
  const existing=await reconcileRibbonPublicPost({pool:store.pool,accountDid:did,fetchImpl});
  if(existing.state!=='no_pending_public_receipt')return {state:existing.state,publicationVerified:existing.publicationVerified===true,receiptPersisted:existing.receiptPersisted===true,...(existing.publicationVerified===true?{permalink:existing.permalink}:{})};
  if(!Number.isFinite(checked)||checked>now||now-checked>7*86400000)return held('rules_review_required');
  // A frequent scheduler can reconcile promptly without repeated provider login or feed calls.
  // DB time and both reservation/write timestamps keep the cap durable across restarts.
  const budget=await store.pool.query("SELECT 1 FROM amaana_ribbon_bluesky_intents WHERE channel_id=$1 AND account_did=$2 AND (created_at>NOW()-INTERVAL '12 hours' OR write_attempted_at>NOW()-INTERVAL '12 hours') LIMIT 1",[CHANNEL,did]);
  if(budget.rows.length)return held('daily_limit');
  const feed=await readPublicFeed({fetchImpl});
  if(!feed.length)return held('public_feed_unavailable');
  const cached=await store.ribbonPublicCatalogMatches(CHANNEL,feed.map(x=>x.videoId));
  const catalog=new Map(cached.filter(x=>x.source?.channelId===CHANNEL&&x.source?.privacyStatus==='public').map(x=>[x.videoId,x]));
  // Match all current feed IDs before imposing the ten-candidate limit.
  const matching=feed.filter(x=>catalog.has(x.videoId));
  const publicCandidates=outreachCandidates(matching,now);
  const candidates=publicCandidates.filter(x=>{
   const cachedGame=outreachCandidates([catalog.get(x.videoId)],now)[0]?.game;
   return !cachedGame||cachedGame===x.game;
  });
  if(!candidates.length)return {...held('no_matching_public_candidate'),feedCount:feed.length,catalogMatchCount:matching.length,recognizedGameCount:publicCandidates.length};
  // Skip all previously attempted or verified videos. Never retry an uncertain write here.
  const prior=await store.pool.query('SELECT video_id FROM amaana_ribbon_bluesky_intents WHERE channel_id=$1 AND account_did=$2',[CHANNEL,did]);
  const seen=new Set(prior.rows.map(x=>x.video_id));
  const candidate=candidates.find(x=>!seen.has(x.videoId));
  if(!candidate)return held('no_new_candidate');
  const auth=await openRibbonSession({enabled:true,ownerApproved:true,handle:env.AMAANA_RIBBON_BLUESKY_HANDLE,expectedDid:did,appPassword:(env.AMAANA_RIBBON_BLUESKY_APP_PASSWORD||env.Bluesky),fetchImpl});
  if(auth.state!=='connected')return held(auth.state);
  const result=await runRibbonBlueskyOnce({store,videoId:candidate.videoId,session:auth.session,enabled:true,now,fetchImpl,
   destination:{kind:'owned_channel',platform:'bluesky',accountDid:did,ownerApproved:true,creatorLinksAllowed:true,game:candidate.game,rulesUrl:RULES,rulesCheckedAt:new Date(checked).toISOString()}});
  // Only allowlisted non-secret fields leave this worker.
  return {state:result.state,publicationVerified:result.publicationVerified===true,receiptPersisted:result.receiptPersisted===true,...(result.publicationVerified===true?{permalink:result.permalink}: {})};
 }catch{return held('cycle_failed');}
}
module.exports={independentRibbonCycle};
