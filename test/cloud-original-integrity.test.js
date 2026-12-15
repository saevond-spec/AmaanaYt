'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{createHash}=require('node:crypto');
const {createContentHasher,verifyCloudOriginal}=require('../src/cloud-original-integrity');
const bytes=Buffer.alloc(4*1024*1024+17,31),sha=x=>createHash('sha256').update(x).digest();
const expected=sha(Buffer.concat([sha(bytes.subarray(0,4*1024*1024)),sha(bytes.subarray(4*1024*1024))])).toString('hex');
const candidate={videoId:'Abcdef12345',fileId:'id:test',revision:'r1',bytes:bytes.length,contentHash:expected};
const metadata={id:candidate.fileId,rev:candidate.revision,size:candidate.bytes,content_hash:expected,name:candidate.videoId+'.mp4',path_lower:'/originals/'+candidate.videoId.toLowerCase()+'.mp4'};
function fixture({m=metadata,b=bytes,status=200}={}){
 let calls=0;
 return {calls:()=>calls,fetcher:async(url,opts)=>{
  calls++;assert.equal(url,'https://content.dropboxapi.com/2/files/download');assert.equal(opts.redirect,'error');
  assert.deepEqual(JSON.parse(opts.headers['Dropbox-API-Arg']),{path:'/Originals/'+candidate.videoId+'.mp4'});
  return new Response(b,{status,headers:{'Dropbox-API-Result':JSON.stringify(m)}});
 }};
}
test('Dropbox content hash is independent of streaming chunk boundaries',()=>{
 const h=createContentHasher();
 for(let i=0;i<bytes.length;i+=333333)h.update(bytes.subarray(i,i+333333));
 assert.deepEqual(h.finish(),{bytes:bytes.length,contentHash:expected});
 assert.throws(()=>h.finish());
});
test('exact metadata and streaming bytes verify without claiming YouTube identity',async()=>{
 const f=fixture(),r=await verifyCloudOriginal({candidate,bearer:'test',fetcher:f.fetcher});
 assert.equal(r.storageBytesVerified,true);assert.equal(r.youtubeSourceIdentityVerified,false);assert.equal(r.publication,false);assert.equal(f.calls(),1);
});
test('reject changed revision, wrong folder, mismatched bytes, truncated and oversized responses',async()=>{
 const corrupt=Buffer.from(bytes);corrupt[0]^=1;
 for(const options of [{m:{...metadata,rev:'r2'}},{m:{...metadata,path_lower:'/other/file.mp4'}},{b:corrupt},{b:bytes.subarray(0,-1)},{b:Buffer.concat([bytes,Buffer.from([1])])},{status:403}]){
  const f=fixture(options);await assert.rejects(verifyCloudOriginal({candidate,bearer:'test',fetcher:f.fetcher}));
 }
 const f=fixture();await assert.rejects(verifyCloudOriginal({candidate:{...candidate,bytes:129*1024*1024},bearer:'test',fetcher:f.fetcher}));assert.equal(f.calls(),0);
});

test('app-root source verifies exact path and refuses arbitrary folders',async()=>{
 const rootCandidate={...candidate,sourceFolder:'app_root'};
 let calls=0;
 const fetcher=async(url,opts)=>{
  calls++;assert.deepEqual(JSON.parse(opts.headers['Dropbox-API-Arg']),{path:'/'+candidate.videoId+'.mp4'});
  return new Response(bytes,{headers:{'Dropbox-API-Result':JSON.stringify({...metadata,path_lower:'/'+candidate.videoId.toLowerCase()+'.mp4'})}});
 };
 assert.equal((await verifyCloudOriginal({candidate:rootCandidate,bearer:'test',fetcher})).storageBytesVerified,true);
 await assert.rejects(verifyCloudOriginal({candidate:{...candidate,sourceFolder:'/other'},bearer:'test',fetcher}));
 assert.equal(calls,1);
});
