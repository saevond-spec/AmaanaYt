'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {applyRepair}=require('../scripts/forge-repair');
const {verifyRepairCommit}=require('../scripts/forge-verify-commit');
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'amaana-forge-delivery-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const git=(...args)=>execFileSync('git',args,{cwd:root,stdio:['ignore','pipe','pipe']}).toString().trim();
 git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 fs.mkdirSync(path.join(root,'src'));
 fs.writeFileSync(path.join(root,'src','a.js'),'module.exports=1;');
 fs.writeFileSync(path.join(root,'src','b.js'),'module.exports=2;');
 const manifest=path.join(root,'package.json');
 fs.writeFileSync(manifest,JSON.stringify({name:'amaana-yt',scripts:{check:'node --check src/a.js',test:'node --test'}},null,2)+'\n');
 git('add','.');git('commit','-qm','base');
 const base=git('rev-parse','HEAD');
 const commit=()=>{git('add','.');git('commit','-qm','repair');return git('rev-parse','HEAD');};
 const digest=()=>crypto.createHash('sha256').update(fs.readFileSync(manifest)).digest('hex');
 return {root,git,base,manifest,commit,digest};
}
test('Forge full local repair delivery: apply, validate syntax, commit, verify receipt, idempotent rerun',t=>{
 const f=fixture(t);
 assert.equal(applyRepair(f.root).state,'repaired');
 const digest=f.digest(),head=f.commit();
 assert.deepEqual(verifyRepairCommit(f.root,{base:f.base,head,digest}),{verified:true,added:1});
 assert.equal(applyRepair(f.root).state,'no_change');
 assert.equal(f.git('status','--porcelain'),'');
 // An interrupted delivery may inspect the already committed exact patch.
 assert.equal(verifyRepairCommit(f.root,{base:f.base,head,digest}).verified,true);
});
test('Reject altered digest and mismatched parent',t=>{
 const f=fixture(t);applyRepair(f.root);const head=f.commit();
 assert.throws(()=>verifyRepairCommit(f.root,{base:f.base,head,digest:'0'.repeat(64)}),/digest/);
 assert.throws(()=>verifyRepairCommit(f.root,{base:head,head,digest:f.digest()}),/parent/);
});
test('Reject unexpected source file changes even with correct manifest digest',t=>{
 const f=fixture(t);applyRepair(f.root);fs.appendFileSync(path.join(f.root,'src','a.js'),'\n// extra');
 const head=f.commit();assert.throws(()=>verifyRepairCommit(f.root,{base:f.base,head,digest:f.digest()}),/unexpected files/);
});
test('Reject test command modifications and weakened validation',t=>{
 const f=fixture(t);applyRepair(f.root);const p=JSON.parse(fs.readFileSync(f.manifest));
 p.scripts.test='echo skipped';fs.writeFileSync(f.manifest,JSON.stringify(p));
 const head=f.commit();assert.throws(()=>verifyRepairCommit(f.root,{base:f.base,head,digest:f.digest()}),/Unexpected manifest changes/);
});
test('Reject injection in a proposed validation addition',t=>{
 const f=fixture(t);const p=JSON.parse(fs.readFileSync(f.manifest));
 p.scripts.check+=' && node --check src/b.js; echo bypass';fs.writeFileSync(f.manifest,JSON.stringify(p));
 const head=f.commit();assert.throws(()=>verifyRepairCommit(f.root,{base:f.base,head,digest:f.digest()}),/Unsafe validation addition/);
});

test('Independent delivery critic rejects separately scoped validation additions',t=>{
 const f=fixture(t);const p=JSON.parse(fs.readFileSync(f.manifest));
 p.scripts.check+=' && node --check src/ribbon-example.js';fs.writeFileSync(f.manifest,JSON.stringify(p));
 const head=f.commit();assert.throws(()=>verifyRepairCommit(f.root,{base:f.base,head,digest:f.digest()}),/outside AmaanaYT scope/);
});
