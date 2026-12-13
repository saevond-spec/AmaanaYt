'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {CHANNEL}=require('../src/community-outreach');
const {parsePlayer,lookupPublicWatchVideo}=require('../src/ribbon-public-watch');
const {independentRibbonCycle}=require('../src/ribbon-independent-runner');
const videoId='abcdefghijk';
const player={playabilityStatus:{status:'OK'},videoDetails:{videoId,channelId:CHANNEL,title:'GTA VI gameplay',shortDescription:'gameplay with a "quote" and }'},microformat:{playerMicroformatRenderer:{isUnlisted:false,externalChannelId:CHANNEL,publishDate:'2026-12-13'}}};
const html=p=>'<html><script>var ytInitialPlayerResponse = '+JSON.stringify(p)+';</script></html>';
test('watch verification demands explicit listed visibility, matching owner and playable video',()=>{
 assert.equal(parsePlayer(html(player),videoId).publicEvidence,'public_watch_player_explicitly_listed');
 for(const p of [{...player,playabilityStatus:{status:'LOGIN_REQUIRED'}},{...player,videoDetails:{...player.videoDetails,isPrivate:true}},{...player,videoDetails:{...player.videoDetails,channelId:'other'}},{...player,microformat:{playerMicroformatRenderer:{...player.microformat.playerMicroformatRenderer,isUnlisted:true}}},{...player,microformat:{playerMicroformatRenderer:{externalChannelId:CHANNEL,publishDate:'2026-12-13'}}}]){
  assert.equal(parsePlayer(html(p),videoId),null);
 }
 assert.equal(parsePlayer(html(player),'abcdefghij2'),null);
 assert.equal(parsePlayer('<html>Consent required</html>',videoId),null);
});
test('watch lookup is one credential-free public page read, refuses HTTP errors and stale responses',async()=>{
 let calls=0;const fetchImpl=async(url,options)=>{calls++;assert.equal(url,'https://www.youtube.com/watch?v='+videoId);assert.equal(options.method,'GET');assert.equal(options.redirect,'error');assert.equal(options.headers.authorization,undefined);return new Response(html(player),{headers:{'content-type':'text/html'}});};
 assert.equal((await lookupPublicWatchVideo(videoId,{fetchImpl})).videoId,videoId);assert.equal(calls,1);
 assert.equal(await lookupPublicWatchVideo(videoId,{fetchImpl:async()=>new Response('blocked',{status:429})}),null);
 assert.equal(await lookupPublicWatchVideo(videoId,{fetchImpl:async()=>new Response(html(player),{headers:{'content-type':'text/html',age:'301'}})}),null);
});
test('independent cycle fails closed before connecting if not enabled or credentials missing',async()=>{
 let calls=0;const fetchImpl=async()=>{calls++;throw Error('unexpected');};
 assert.equal((await independentRibbonCycle({env:{},fetchImpl})).state,'disabled');
 const env={AMAANA_RIBBON_BLUESKY_ENABLED:'true',AMAANA_RIBBON_PUBLIC_FEED_ONLY:'true',AMAANA_RIBBON_INDEPENDENT_PUBLISH:'true'};
 assert.equal((await independentRibbonCycle({env,fetchImpl})).state,'credentials_required');assert.equal(calls,0);
});

test('runner refuses cached candidates absent from the live public feed before authenticating',async()=>{
 const env={AMAANA_RIBBON_BLUESKY_ENABLED:'true',AMAANA_RIBBON_PUBLIC_FEED_ONLY:'true',AMAANA_RIBBON_INDEPENDENT_PUBLISH:'true',AMAANA_RIBBON_BLUESKY_ACCOUNT_DID:'did:plc:abcdefghijklmnopqrstuvwx',AMAANA_RIBBON_BLUESKY_HANDLE:'fixture.bsky.social',Bluesky:'test-test-test-test',AMAANA_RIBBON_RULES_CHECKED_AT:'2026-12-13'};
 const now=Date.parse('2026-12-13T20:00:00Z');
 let reads=0;
 const xml='<feed><yt:channelId>'+CHANNEL.slice(2)+'</yt:channelId><entry><yt:videoId>'+videoId+'</yt:videoId><yt:channelId>'+CHANNEL+'</yt:channelId><title>GTA VI gameplay</title><published>2026-12-13T10:00:00Z</published></entry></feed>';
 const result=await independentRibbonCycle({env,now,store:{pool:{query:async()=>({rows:[]})},ribbonPublicCatalogMatches:async(channel,ids)=>{assert.equal(channel,CHANNEL);assert.deepEqual(ids,[videoId]);return [];}},fetchImpl:async(url,opts)=>{reads++;assert.ok(url.includes('/feeds/videos.xml'));assert.equal(opts.headers.authorization,undefined);return new Response(xml,{headers:{'content-type':'application/atom+xml'}});}});
 assert.equal(result.state,'no_matching_public_candidate');assert.equal(result.publicationVerified,false);assert.equal(reads,1);
});

test('exact matching uses fresh feed description and skips already attempted video before authentication',async()=>{
 const env={AMAANA_RIBBON_BLUESKY_ENABLED:'true',AMAANA_RIBBON_PUBLIC_FEED_ONLY:'true',AMAANA_RIBBON_INDEPENDENT_PUBLISH:'true',AMAANA_RIBBON_BLUESKY_ACCOUNT_DID:'did:plc:abcdefghijklmnopqrstuvwx',AMAANA_RIBBON_BLUESKY_HANDLE:'fixture.bsky.social',Bluesky:'test-test-test-test',AMAANA_RIBBON_RULES_CHECKED_AT:'2026-12-13'};
 const now=Date.parse('2026-12-13T20:00:00Z');
 const xml='<feed><yt:channelId>'+CHANNEL+'</yt:channelId><entry><yt:videoId>'+videoId+'</yt:videoId><yt:channelId>'+CHANNEL+'</yt:channelId><title>My gameplay session</title><published>2026-12-13T10:00:00Z</published><media:group><media:description>GTA VI gameplay</media:description></media:group></entry></feed>';
 let reads=0;
 const result=await independentRibbonCycle({env,now,store:{ribbonPublicCatalogMatches:async(channel,ids)=>{assert.equal(channel,CHANNEL);assert.deepEqual(ids,[videoId]);return [{videoId,source:{channelId:CHANNEL,privacyStatus:'public',title:'GTA VI gameplay',publishedAt:'2026-12-13T10:00:00Z'}}];},pool:{query:async(sql)=>({rows:sql.includes('write_attempted_at')?[]:[{video_id:videoId}]})}},fetchImpl:async(url)=>{reads++;assert.ok(url.includes('/feeds/videos.xml'));return new Response(xml,{headers:{'content-type':'application/atom+xml'}});}});
 assert.equal(result.state,'no_new_candidate');assert.equal(reads,1);
});

test('12-hour cap survives restart and skips feed and credential exchange',async()=>{
 const env={AMAANA_RIBBON_BLUESKY_ENABLED:'true',AMAANA_RIBBON_PUBLIC_FEED_ONLY:'true',AMAANA_RIBBON_INDEPENDENT_PUBLISH:'true',AMAANA_RIBBON_BLUESKY_ACCOUNT_DID:'did:plc:abcdefghijklmnopqrstuvwx',AMAANA_RIBBON_BLUESKY_HANDLE:'fixture.bsky.social',Bluesky:'test-test-test-test',AMAANA_RIBBON_RULES_CHECKED_AT:'2026-12-13'};
 const now=Date.parse('2026-12-13T20:00:00Z');let calls=0,queries=0;
 const store={pool:{query:async(sql,args)=>{queries++;assert.deepEqual(args,[CHANNEL,env.AMAANA_RIBBON_BLUESKY_ACCOUNT_DID]);return {rows:sql.includes("INTERVAL '12 hours'")?[{}]:[]};}}};
 const fetchImpl=async()=>{calls++;throw Error('network must not run');};
 for(let i=0;i<2;i++)assert.equal((await independentRibbonCycle({store,env,now,fetchImpl})).state,'daily_limit');
 assert.equal(calls,0);assert.equal(queries,4);
});
test('expired rules review holds new posts before any external request',async()=>{
 const env={AMAANA_RIBBON_BLUESKY_ENABLED:'true',AMAANA_RIBBON_PUBLIC_FEED_ONLY:'true',AMAANA_RIBBON_INDEPENDENT_PUBLISH:'true',AMAANA_RIBBON_BLUESKY_ACCOUNT_DID:'did:plc:abcdefghijklmnopqrstuvwx',AMAANA_RIBBON_BLUESKY_HANDLE:'fixture.bsky.social',Bluesky:'test-test-test-test',AMAANA_RIBBON_RULES_CHECKED_AT:'2026-12-01'};
 const now=Date.parse('2026-12-13T20:00:00Z');let calls=0;
 const result=await independentRibbonCycle({env,now,store:{pool:{query:async()=>({rows:[]})}},fetchImpl:async()=>{calls++;throw Error('unexpected');}});
 assert.equal(result.state,'rules_review_required');assert.equal(calls,0);
});
