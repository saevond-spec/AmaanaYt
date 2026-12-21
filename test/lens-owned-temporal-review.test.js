'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {chooseReviewRange,localVisionEndpoint,assessTemporalEvidence,reviewOwnedRange}=require('../src/lens-owned-temporal-review');
const id='abcdefghijk',hash='a'.repeat(64);
const candidate={videoId:id,revision:'rev1',contentHash:hash};
const integrity={...candidate,storageBytesVerified:true};
const h=(type,startSeconds,endSeconds)=>({type,startSeconds,endSeconds,evidence:'visible event',hook:'setup',payoff:'payoff',approximate:true,mediaVerified:false});
const range=chooseReviewRange(id,{gameplayHighlights:[h('combat',0,15),h('funny',30,48)]});
const frames=Array.from({length:5},(_,i)=>({sha256:String(i+1).repeat(64),timestampSeconds:33+i*3,data:'aGVsbG8=',mimeType:'image/jpeg'}));
const raw={activeGameplay:true,ordinaryGameplay:false,type:'funny',confidence:.91,phases:['setup','event','payoff'].map((phase,i)=>({phase,frameIndex:i*2,evidence:'distinct visible evidence '+phase,confidence:.91}))};
const env={AMAANA_LENS_LOCAL_VISION_ENABLED:'true',GAMEPLAY_VISION_OLLAMA_BASE_URL:'http://127.0.0.1:11434'};
test('Lens prioritizes funny and clutch leads without accepting a cached timestamp',()=>{
 assert.equal(range.type,'funny');assert.equal(range.accepted,false);
 assert.equal(chooseReviewRange(id,{gameplayHighlights:[{...h('funny',5,10),mediaVerified:true}]}),null);
});
test('local-only model gate rejects remote, disabled, and credential-bearing endpoints',()=>{
 assert.equal(localVisionEndpoint(env).url,'http://127.0.0.1:11434/api/chat');
 for(const url of ['https://api.example.com','http://127.0.0.1.evil.example','http://user:pass@localhost:11434','http://localhost:11434/a','http://10.0.0.1:11434'])assert.equal(localVisionEndpoint({...env,GAMEPLAY_VISION_OLLAMA_BASE_URL:url}),null);
 assert.equal(localVisionEndpoint({}),null);
});
test('temporal review rejects ordinary, duplicate, uncertain and out-of-order evidence',()=>{
 assert.equal(assessTemporalEvidence(raw,frames).modelCorroboratedExceptionalCandidate,true);
 assert.equal(assessTemporalEvidence(raw,frames).exceptionalGameplayVerified,false);
 for(const changed of [{...raw,ordinaryGameplay:true},{...raw,confidence:.7},{...raw,phases:[raw.phases[1],raw.phases[0],raw.phases[2]]},{...raw,phases:raw.phases.map(p=>({...p,evidence:'same generic evidence'}))}])assert.equal(assessTemporalEvidence(changed,frames).semanticGameplayVerified,false);
 assert.equal(assessTemporalEvidence(raw,frames.map(f=>({...f,sha256:hash}))).semanticGameplayVerified,false);
});
test('fixture end-to-end review binds five requested offsets to hashes without paid calls or publication',async()=>{
 let decode=0,requests=0;
 const video={sampleOwnedGameplayWindow:async(_input,_dir,opts)=>{decode++;assert.equal(opts.start,30);assert.equal(opts.end,48);return {durationSeconds:100,frames};}};
 const args={candidate,integrity,range,video,input:'fixture',directory:'fixture',canRender:()=>true,env:{},fetcher:async()=>{requests++;throw Error('unexpected');}};
 const blocked=await reviewOwnedRange({...args,integrity:{...integrity,revision:'different'}});assert.equal(blocked.state,'await_source_frames');assert.equal(decode,0);
 const decoded=await reviewOwnedRange(args);assert.equal(decoded.state,'decoded_frames_local_vision_unavailable');assert.equal(decoded.frames.length,5);assert.equal(requests,0);assert.equal(decoded.semanticGameplayVerified,false);
 const reviewed=await reviewOwnedRange({...args,env,fetcher:async(url,options)=>{requests++;assert.equal(url,'http://127.0.0.1:11434/api/chat');assert.equal(options.redirect,'error');assert.equal(JSON.parse(options.body).messages[0].images.length,5);return {ok:true,json:async()=>({message:{content:JSON.stringify(raw)}})};}});
 assert.equal(reviewed.state,'model_corroborated_review_required');assert.equal(requests,1);assert.equal(reviewed.phaseEvidence.length,3);
 assert.equal(reviewed.exactTimestampsVerified,false);assert.equal(reviewed.sourceIdentityVerified,false);assert.equal(reviewed.exceptionalGameplayVerified,false);assert.equal(reviewed.automaticPublication,false);assert.equal(reviewed.paidProviderCalls,0);assert.ok(!JSON.stringify(reviewed).includes(frames[0].data));
});
