'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {planRepair,applyRepair}=require('../scripts/forge-repair');
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'amaana-forge-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 fs.mkdirSync(path.join(root,'src'));
 fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'amaana-yt',scripts:{check:'node --check src/a.js',test:'node --test'}}));
 fs.writeFileSync(path.join(root,'src','a.js'),'module.exports=1;');
 return root;
}
test('Forge diagnoses and actually repairs missing syntax coverage; rerun is idempotent',t=>{
 const root=fixture(t);
 fs.writeFileSync(path.join(root,'src','new-module.js'),'module.exports=2;');
 assert.deepEqual(planRepair(root).added,['src/new-module.js']);
 assert.equal(applyRepair(root).state,'repaired');
 const p=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
 assert.equal(p.scripts.check,'node --check src/a.js && node --check src/new-module.js');
 assert.equal(p.scripts.test,'node --test');
 assert.equal(applyRepair(root).state,'no_change');
});
test('invalid code cannot be admitted into check configuration',t=>{
 const root=fixture(t),manifest=path.join(root,'package.json');
 const before=fs.readFileSync(manifest,'utf8');
 fs.writeFileSync(path.join(root,'src','broken.js'),'const =');
 assert.throws(()=>applyRepair(root));
 assert.equal(fs.readFileSync(manifest,'utf8'),before);
});
test('untrusted shell commands require manual review',t=>{
 const root=fixture(t),manifest=path.join(root,'package.json');
 fs.writeFileSync(manifest,JSON.stringify({name:'amaana-yt',scripts:{check:'node --check src/a.js; echo bad'}}));
 assert.equal(applyRepair(root).state,'manual_review');
});
test('source symlinks and unrelated files are excluded',t=>{
 const root=fixture(t);
 fs.symlinkSync(path.join(root,'src','a.js'),path.join(root,'src','linked.js'));
 fs.writeFileSync(path.join(root,'src','notes.txt'),'ignore');
 assert.equal(planRepair(root).state,'no_change');
});
test('wrong project identity fails closed',t=>{
 const root=fixture(t);
 fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'other',scripts:{check:'node --check src/a.js'}}));
 assert.throws(()=>planRepair(root),/AmaanaYT/);
});

test('Forge excludes separately scoped Ribbon and vidIQ files from new repairs',t=>{
 const root=fixture(t);
 fs.writeFileSync(path.join(root,'src','ribbon-example.js'),'const =');
 fs.writeFileSync(path.join(root,'src','vidiq-example.js'),'const =');
 fs.writeFileSync(path.join(root,'src','amaana-new.js'),'module.exports=2;');
 assert.deepEqual(planRepair(root).added,['src/amaana-new.js']);
 assert.equal(applyRepair(root).state,'repaired');
});
