'use strict';
// Forge is a bounded repair agent, not a shell or an unrestricted code model.
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const name=/^[A-Za-z0-9][A-Za-z0-9_-]*\.js$/;
const command=/^node --check ((?:src|scripts|public)\/[A-Za-z0-9][A-Za-z0-9_-]*\.js)$/;
function planRepair(root){
 const manifest=path.join(root,'package.json');
 if(!fs.lstatSync(manifest).isFile()||fs.lstatSync(manifest).isSymbolicLink())throw Error('Unsafe manifest');
 const original=fs.readFileSync(manifest,'utf8'),pkg=JSON.parse(original);
 if(pkg.name!=='amaana-yt'||typeof pkg.scripts?.check!=='string')throw Error('AmaanaYT manifest required');
 const parts=pkg.scripts.check.split(' && ');
 if(!parts.every(p=>command.test(p)))return {state:'manual_review',reason:'unsupported_check_script',added:[]};
 const covered=new Set(parts.map(p=>p.match(command)[1]));
 const src=path.join(root,'src');
 if(!fs.lstatSync(src).isDirectory()||fs.lstatSync(src).isSymbolicLink())throw Error('Unsafe source directory');
 const entries=fs.readdirSync(src,{withFileTypes:true});
 if(entries.length>1000)throw Error('Source inventory exceeds limit');
 const added=entries.filter(e=>e.isFile()&&name.test(e.name)&&!/^(?:ribbon|vidiq)[-_]/i.test(e.name)).map(e=>'src/'+e.name).filter(p=>!covered.has(p)).sort();
 if(!added.length)return {state:'no_change',added:[]};
 return {state:'repair_ready',added,original,next:JSON.stringify({...pkg,scripts:{...pkg.scripts,check:[...parts,...added.map(p=>'node --check '+p)].join(' && ')}},null,2)+'\n'};
}
function applyRepair(root,{check=(file)=>execFileSync(process.execPath,['--check',file],{timeout:10000,stdio:'pipe'})}={}){
 const plan=planRepair(root);
 if(plan.state!=='repair_ready')return plan;
 for(const file of plan.added){
  const full=path.join(root,file),stat=fs.lstatSync(full);
  if(!stat.isFile()||stat.isSymbolicLink())throw Error('Source changed during repair');
  check(full);
 }
 const manifest=path.join(root,'package.json');
 if(fs.readFileSync(manifest,'utf8')!==plan.original)throw Error('Manifest changed during repair');
 const temp=path.join(root,'.forge-package-'+process.pid+'.tmp');
 try{fs.writeFileSync(temp,plan.next,{flag:'wx',mode:0o644});fs.renameSync(temp,manifest);}
 finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
 return {state:'repaired',added:plan.added,changedFiles:['package.json']};
}
if(require.main===module){
 try{
  const root=path.resolve(__dirname,'..');
  const apply=process.argv.includes('--apply');
  const result=apply?applyRepair(root):planRepair(root);
  const {state,added,reason,changedFiles}=result;
  console.log(JSON.stringify({state,added,reason,changedFiles}));
  if(state==='manual_review')process.exitCode=2;
 }catch(error){console.error('Forge repair failed: '+error.message);process.exitCode=1;}
}
module.exports={planRepair,applyRepair};
