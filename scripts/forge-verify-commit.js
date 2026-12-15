'use strict';
const {execFileSync}=require('node:child_process');
const crypto=require('node:crypto');
const SHA=/^[a-f0-9]{40}$/;
const DIGEST=/^[a-f0-9]{64}$/;
function git(root,args){return execFileSync('git',args,{cwd:root,timeout:10000,maxBuffer:1024*1024,stdio:['ignore','pipe','pipe']});}
function verifyRepairCommit(root,{base,head,digest}){
 if(!SHA.test(base)||!SHA.test(head)||!DIGEST.test(digest))throw Error('Invalid repair receipt');
 const parents=git(root,['rev-list','--parents','-n','1',head]).toString().trim().split(/\s+/);
 if(parents.length!==2||parents[1]!==base)throw Error('Repair parent mismatch');
 const paths=git(root,['diff','--name-only','-z',base,head]).toString().split('\0').filter(Boolean);
 if(paths.length!==1||paths[0]!=='package.json')throw Error('Repair changed unexpected files');
 const original=JSON.parse(git(root,['show',base+':package.json']).toString());
 const bytes=git(root,['show',head+':package.json']);
 if(crypto.createHash('sha256').update(bytes).digest('hex')!==digest)throw Error('Repair digest mismatch');
 const patched=JSON.parse(bytes.toString());
 const before=original.scripts?.check?.split(' && '),after=patched.scripts?.check?.split(' && ');
 if(original.name!=='amaana-yt'||!before||!after||after.length<=before.length||!before.every((p,i)=>p===after[i]))throw Error('Validation coverage weakened');
 const additions=after.slice(before.length);
 if(additions.some(p=>/^node --check src\/(?:ribbon|vidiq)[-_]/i.test(p)))throw Error('Repair outside AmaanaYT scope');
 if(new Set(after).size!==after.length||!additions.every(p=>/^node --check src\/[A-Za-z0-9][A-Za-z0-9_-]*\.js$/.test(p)))throw Error('Unsafe validation addition');
 patched.scripts.check=original.scripts.check;
 if(JSON.stringify(patched)!==JSON.stringify(original))throw Error('Unexpected manifest changes');
 return {verified:true,added:additions.length};
}
if(require.main===module){
 try{console.log(JSON.stringify(verifyRepairCommit(process.cwd(),{base:process.argv[2],head:process.argv[3],digest:process.argv[4]})));}
 catch(e){console.error('Forge delivery rejected: '+e.message);process.exitCode=1;}
}
module.exports={verifyRepairCommit};
