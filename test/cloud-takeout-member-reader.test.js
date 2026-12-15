'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{deflateRawSync}=require('node:zlib'),{createHash}=require('node:crypto');
const {readMember}=require('../src/cloud-takeout-archive');
const name='Takeout/YouTube and YouTube Music/videos/example.mp4',data=Buffer.from('123456789');
function fixture(method=8,crc=0xcbf43926){
 const n=Buffer.from(name),packed=method===8?deflateRawSync(data):data;
 const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt16LE(method,8);local.writeUInt32LE(crc,14);local.writeUInt32LE(packed.length,18);local.writeUInt32LE(data.length,22);local.writeUInt16LE(n.length,26);
 const body=Buffer.concat([local,n,packed]),central=Buffer.alloc(46);central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,6);central.writeUInt16LE(method,10);central.writeUInt32LE(crc,16);central.writeUInt32LE(packed.length,20);central.writeUInt32LE(data.length,24);central.writeUInt16LE(n.length,28);
 const dir=Buffer.concat([central,n]),end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);end.writeUInt32LE(dir.length,12);end.writeUInt32LE(body.length,16);
 const zip=Buffer.concat([body,dir,end]),archive={'.tag':'file',name:'takeout-example.zip',path_lower:'/originals/takeout-example.zip',id:'id:example',rev:'r1',size:zip.length,content_hash:'a'.repeat(64)};
 const fetcher=async(url,opts)=>{const [start,end]=opts.headers.Range.match(/\d+/g).map(Number);return {status:206,headers:new Headers({'Content-Range':'bytes '+start+'-'+end+'/'+zip.length,'Dropbox-API-Result':JSON.stringify(archive)}),body:new ReadableStream({start(c){c.enqueue(zip.subarray(start,end+1));c.close();}})};};
 return {archive,fetcher,bearer:'synthetic',name};
}
test('extract exact stored and deflated ZIP members and verify CRC and SHA256',async()=>{
 for(const method of [0,8]){
  const chunks=[],r=await readMember({...fixture(method),onChunk:c=>chunks.push(c)});
  assert.deepEqual(Buffer.concat(chunks),data);assert.equal(r.sha256,createHash('sha256').update(data).digest('hex'));assert.equal(r.memberCrcVerified,true);assert.equal(r.sourceIdentityVerified,false);
 }
});
test('reject oversized, unknown and corrupted members',async()=>{
 const onChunk=()=>{};
 await assert.rejects(readMember({...fixture(),maxBytes:8,onChunk}),/Unsupported member/);
 await assert.rejects(readMember({...fixture(),name:name.replace('example','missing'),onChunk}),/Member not found/);
 await assert.rejects(readMember({...fixture(8,0),onChunk}),/Member integrity mismatch/);
 await assert.rejects(readMember({...fixture(),name:'../escape.mp4',onChunk}),/Unapproved member/);
});
