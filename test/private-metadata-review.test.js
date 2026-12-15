'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {privateMetadataReceipt,TARGET,VERSION}=require('../src/private-metadata-review');
const source={channelId:TARGET,privacyStatus:'private',title:'GTA VI street racing',description:'',tags:['GTA VI'],durationSeconds:45};
test('private catalog seeds retain exact titles, edition, tags and private visibility',()=>{
 const r=privateMetadataReceipt(source);
 assert.equal(r.version,VERSION);assert.equal(r.metadataState,'draft_ready');
 assert.equal(r.proposal.description,'Game: GTA 6\nRecording title: GTA VI street racing');
 assert.equal(r.proposal.title,source.title);assert.deepEqual(r.proposal.tags,source.tags);
 assert.equal(r.visibility,'private');assert.equal(r.substantive,false);
 assert.equal(r.evidenceLevel,'title_only');assert.equal(r.shortDurationCandidate,true);
 assert.equal(r.publicationAuthorized,false);assert.equal(r.automaticPublication,false);
 assert.equal(r.automaticMetadataWrite,false);assert.equal(r.sourceMediaVerified,false);
});
test('private lane never prepares public, unlisted, foreign or ambiguous recordings',()=>{
 for(const s of [{...source,privacyStatus:'public'},{...source,privacyStatus:'unlisted'},{...source,channelId:'other'}]){
  const r=privateMetadataReceipt(s);assert.equal(r.metadataState,'ineligible');assert.equal(r.proposal,undefined);
 }
 for(const title of ['GTA 5 vs GTA 6 racing','GTA VI gameplay','test upload GTA VI racing','']){
  const r=privateMetadataReceipt({...source,title});assert.equal(r.metadataState,'held');assert.equal(r.proposal,undefined);
 }
});
test('private existing-description draft preserves all original content and makes no new claim',()=>{
 const s={...source,title:'Apex Legends rooftop rescue',description:'https://example.com\nApex Legends rooftop rescue sequence is documented in this recording.\nAffiliate disclosure: paid links.'};
 const r=privateMetadataReceipt(s);
 assert.equal(r.metadataState,'draft_ready');assert.equal(r.substantive,true);
 assert.equal(r.proposal.description,'Apex Legends rooftop rescue sequence is documented in this recording.\n\n'+s.description);
 assert.equal(r.automaticMetadataWrite,false);
 assert.equal(privateMetadataReceipt({...s,description:'Apex Legends rooftop rescue sequence is documented in this recording.'}).metadataState,'no_change');
});
test('private catalog receipt save is fingerprinted, channel-scoped and isolated from public queues',async t=>{
 const store=require('../src/store'),originalQuery=store.pool.query,originalConnect=store.pool.connect;
 const calls=[];
 store.pool.connect=async()=>({query:(...args)=>store.pool.query(...args),release(){}});
 store.pool.query=async(sql,params)=>{
  calls.push({sql,params});
  if(sql.includes('AS "videoId"')&&sql.includes('amaana_private_review'))return {rows:[{videoId:'abcdefghijk',fingerprint:'fp',source}]};
  if(sql.includes('WITH incoming AS')&&sql.includes('INSERT INTO amaana_private_review'))return {rows:[{saved:1}]};
  if(sql.includes('AS "metadataDraftsReady"'))return {rows:[{total:1,reviewed:1,metadataDraftsReady:1}]};
  return {rows:[],rowCount:0};
 };
 t.after(()=>{store.pool.query=originalQuery;store.pool.connect=originalConnect;});
 await assert.rejects(store.reviewPrivateCatalog('other',200),/scope/);
 const report=await store.reviewPrivateCatalog(TARGET,200);
 assert.equal(report.saved,1);assert.equal(report.metadataDraftsReady,1);assert.equal(report.additionalAiCalls,0);
 const save=calls.find(x=>x.sql.includes('WITH incoming AS')&&x.sql.includes('INSERT INTO amaana_private_review'));
 assert.ok(save.sql.includes("p.source->>'privacyStatus'='private'"));
 assert.ok(save.sql.includes('=i.fingerprint'));
 assert.ok(save.sql.includes('private-review-v2'));
 assert.equal(JSON.parse(save.params[1])[0].receipt.automaticPublication,false);
 assert.equal(calls.some(x=>/UPDATE amaana_seo_packages|INSERT INTO amaana_seo_packages/.test(x.sql)),false);
});