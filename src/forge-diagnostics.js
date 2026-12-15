'use strict';
// Read-only diagnostics distinguish defects from external dependencies.
// Never feed runtime data into shell commands, edit production files or retry uncertain writes.
function forgeDiagnostics(snap,stamp){
 const off=snap.offline||{},at=Date.parse(off.checkedAt||''),fresh=Number.isFinite(at)&&at<=stamp&&stamp-at<=900000;
 const findings=[];
 const push=(id,category,action)=>findings.push({id,category,action,automaticWrite:false});
 if(!fresh)push('evidence_stale','evidence','refresh_existing_worker_snapshot');
 else{
  if(Date.parse(off.quotaBlockedUntil)>stamp)push('quota_hold','external_dependency','respect_quota_reset');
  if(off.uploadReconciliation?.ambiguous>0||off.uploadReconciliation?.missingTimestampNoMatch>0)push('uncertain_uploads','reconciliation','reconcile_receipts_never_retry');
  if(off.privateReview?.descriptionMissing>0)push('missing_descriptions','content_evidence','obtain_corroborated_source');
 }
 if(snap.readback?.titleMismatches>0)push('metadata_mismatch','reconciliation','inspect_readback_before_patch');
 if(snap.monetization?.regularVideoAction==='studio_required')push('studio_permission','external_dependency','verify_owner_authorized_studio_access');
 return {name:'Forge',version:1,findings,codeRepairRecipes:['missing_js_syntax_coverage'],repository:'saevond-spec/AmaanaYt',execution:'validated_repository_workflow',automaticMerge:false,automaticDeployment:false,externalApiCalls:0};
}
module.exports={forgeDiagnostics};
