'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {stageCloudUpload}=require('../src/cloud-private-upload');
const {createCloudPublication}=require('../src/cloud-publication');
const CHANNEL='UC8C-RJ78JgAYHcNzptz2r7w',hash='a'.repeat(64),source='Abcdef12345',target='Zbcdef12345';
const entry={videoId:source,contentHash:hash,ownerAttestsOriginal:true,allowAutomaticPublic:true,title:'Owned gameplay highlight',description:'Original gameplay',madeForKids:false};
function fixture(patch={}){
 const env={AMAANA_CLOUD_ORIGINALS_ENABLED:'true',AMAANA_CLOUD_PRIVATE_UPLOAD_ENABLED:'true',AMAANA_CLOUD_PUBLICATION_ENABLED:'true',AMAANA_CLOUD_APPROVED_ORIGINALS:JSON.stringify([{...entry,...patch}])};
 let receipt,draft,pubClaim=false,uploads=0,writes=0,visibility='private',processed=true,loseRead=false,clock=Date.parse('2026-12-15T00:00:00Z');
 const store={
  claimCloudUpload:async(k,r)=>{assert.equal(k,hash);if(receipt)return false;receipt=r;return true;},
  saveCloudUpload:async(k,r)=>{assert.equal(k,hash);receipt=r;},
  getCloudUpload:async()=>receipt,
  addDraft:async d=>{draft=d;},
  getDraft:async()=>draft,
  claimCloudPublish:async()=>{if(pubClaim)return false;pubClaim=true;return true;},
  claimDraftForPublication:async(id,vid)=>{if(draft?.id!==id||draft.youtubeVideoId!==vid||draft.status!=='awaiting_owner_approval')return null;draft={...draft,status:'publishing',publicationStatus:'publishing',publicationClaimId:'claim'};return draft;},
  finishDraftPublicationClaim:async(id,claim,p)=>{if(draft?.id!==id||draft.publicationClaimId!==claim||draft.status==='excluded_by_owner')return null;draft={...draft,...p,publicationClaimId:p.publicationStatus==='ambiguous'?claim:null};return draft;}
 };
 const read=async id=>{if(id===target&&loseRead)throw Error('Lost readback');return {id,snippet:{channelId:CHANNEL,title:entry.title,description:entry.description},status:{privacyStatus:id===source?'public':visibility,uploadStatus:processed?'processed':'uploaded',selfDeclaredMadeForKids:false},processingDetails:{processingStatus:processed?'succeeded':'processing'}};};
 const youtube={isConnected:async()=>true,canApprove:async()=>true,getVideo:read,getVideoVisibility:read,uploadPrivate:async a=>{assert.equal(a.expectedChannelId,CHANNEL);uploads++;return {id:target};},publish:async(id,at,ch)=>{assert.equal(id,target);assert.equal(ch,CHANNEL);writes++;visibility='public';}};
 const candidate={videoId:source,revision:'r1',contentHash:hash};
 const stage=()=>stageCloudUpload({candidate,integrity:{...candidate,storageBytesVerified:true},render:{decoded:true,width:1080,height:1920},output:'/tmp/mock.mp4',store,youtube,env,canRender:()=>true,clock:()=>clock});
 const run=()=>createCloudPublication({store,youtube,env,clock:()=>clock,logger:{},quotaBlock:async()=>null}).run();
 return {stage,run,store,youtube,env,counts:()=>({uploads,writes}),receipt:()=>receipt,draft:()=>draft,setProcessed:v=>{processed=v},setLoseRead:v=>{loseRead=v},setDraft:p=>{draft={...draft,...p}},advance:()=>{clock+=3600000}};
}
test('simulate private upload through processing, public readback and restart without duplicates',async()=>{
 const f=fixture();assert.equal((await f.stage()).state,'verified_private');
 f.setProcessed(false);assert.equal((await f.run()).publications,0);
 f.setProcessed(true);f.advance();assert.equal((await f.run()).publications,1);
 assert.equal(f.receipt().state,'public_verified');assert.equal(f.draft().publicationStatus,'published');
 f.advance();await f.run();await f.stage();assert.deepEqual(f.counts(),{uploads:1,writes:1});
});
test('lost publication response is recovered by exact public readback after restart',async()=>{
 const f=fixture();await f.stage();const orig=f.youtube.publish;
 f.youtube.publish=async(...a)=>{await orig(...a);f.setLoseRead(true);throw Error('lost response');};
 assert.equal((await f.run()).publications,0);assert.equal(f.receipt().state,'publication_uncertain');
 f.setLoseRead(false);f.advance();assert.equal((await f.run()).verified,1);
 assert.equal(f.receipt().state,'public_verified');assert.equal(f.draft().publicationStatus,'published');assert.deepEqual(f.counts(),{uploads:1,writes:1});
});
test('no explicit public consent or owner exclusion means zero public mutations',async()=>{
 const f=fixture({allowAutomaticPublic:false});await f.stage();assert.equal((await f.run()).state,'consent_required');assert.equal(f.counts().writes,0);
 const g=fixture();await g.stage();g.setDraft({status:'excluded_by_owner'});await g.run();assert.equal(g.counts().writes,0);
});
test('foreign destination or changed title cannot publish',async()=>{
 for(const patch of [{snippet:{channelId:'foreign'}},{snippet:{channelId:CHANNEL,title:'changed',description:entry.description}}]){
  const f=fixture();await f.stage();const orig=f.youtube.getVideo;f.youtube.getVideo=async id=>({...await orig(id),...patch});await f.run();assert.equal(f.counts().writes,0);
 }
});
test('full hash receipt persistence uses original namespace with dedicated queries',()=>{
 const s=require('node:fs').readFileSync(require.resolve('../src/store'),'utf8');
 assert.match(s,/async function saveCloudUpload\(hash,value\)/);
 assert.match(s,/UPDATE amaana_state SET value=\$2::jsonb,updated_at=NOW\(\) WHERE key=\$1/);
 assert.doesNotMatch(s,/saveCloudUpload=\(hash,value\)=>saveEncryptedState/);
});
