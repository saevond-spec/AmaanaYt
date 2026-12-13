'use strict';
// Every role has a concrete next action and an explicit authority boundary.
// A diagnostic receipt is not evidence that the bottleneck was repaired.
const actions=Object.freeze({
1:['studio_owner','Verify regular-video monetization access in authorized Studio','authorization'],
2:['worker','Run existing Japanese scheduler with provider backoff','provider'],
3:['owner','Verify publication consent and native publishing readiness','authorization'],
4:['worker','Probe existing native rendering readiness without enabling publication','native_readiness'],
5:['owner','Acquire owner-controlled YouTube source media','source_media'],
6:['local','Inspect cached legacy upload matches; never bind or retry uncertain uploads','upload_evidence'],
7:['owner','Reconcile missing historical video through owner-visible Studio receipt; never reupload','historical_receipt'],
8:['provider','Verify video-analysis permission and provider recovery','provider'],
9:['worker','Refresh existing authorized Short view samples and coordinate daily channel growth evidence and research','analytics'],
10:['worker','Probe Twitch metadata capability; do not attempt unsupported VOD writes','twitch_capability'],
11:['worker','Continue bounded monetization inventory scan','inventory'],
12:['worker','Schedule existing SEO publisher and generation worker','seo'],
13:['local','Measure narrow drafts and prioritize substantive evidence','seo_quality'],
14:['local','Measure cached footage analysis coverage','analysis_coverage'],
15:['worker','Run existing bounded playlist backlog assignment and record actual results','playlist_coverage'],
16:['worker','Start existing archive discovery worker with unchanged source policy','archive'],
17:['worker','Recover expired SEO processing leases for the verified channel; preserve active claims and retry hold','seo_receipts'],
18:['local','Check provider retry timestamp without resetting backoff','retry'],
19:['local','Check shared quota hold without forcing writes','quota'],
20:['worker','Check production database health through existing health handler','health'],
21:['owner','Coordinate source-accurate thumbnail editing, decoded image quality gates and verified publication; retain 1080p media review','media_quality'],
22:['local','Read stored SEO title mismatch count without overwriting owner edits','seo_readback'],
23:['worker','Run existing bounded publication readback and record actual verification results','seo_readback'],
24:['worker','Start existing offline evidence recovery and preparation','offline_recovery'],
25:['local','Count holds requiring stronger topic evidence','topic_evidence'],
26:['local','Count source-constraint holds; preserve source claims','source_constraints'],
27:['local','Count tag-budget holds; preserve existing substantive tags','tag_budget'],
28:['owner','Reconcile concurrent Work edits before regenerating stale packages','coordination'],
29:['studio_owner','Coordinate caption inventory, descriptive audio and global dubbing; verify Studio-only features','accessibility'],
30:['studio_owner','Verify future-upload monetization defaults in Studio','authorization'],
31:['owner','Review public repository exposure and secret handling','repository_review'],
32:['owner','Review single-instance service continuity without plan changes','hosting'],
33:['local','Measure process RSS within free hosting capacity','memory'],
34:['owner','Review host CPU metrics and avoid unnecessary parallel rendering','cpu'],
35:['owner','Verify exact production database identity without exposing connection strings','database_identity'],
36:['owner','Review database pool pressure and connection limits','database_pool'],
37:['local','Measure process uptime and deployment continuity','uptime'],
38:['owner','Inspect available host HTTP metrics; do not invent missing samples','http_metrics'],
39:['owner','Coordinate permission-based community promotion, public video candidates and authorized TikTok delivery receipts','tiktok_receipt'],
40:['owner','Review owner session policy without weakening authentication','session'],
41:['owner','Run separate scoped application security audit','security'],
42:['studio_owner','Resolve regular-video Studio action queue with verified access','authorization']
});
function taskForRole(role){
 const action=actions[role.id];
 if(!action)throw Error('Missing role action contract');
 const [authority,task,dependency]=action;
 const local=authority==='local', worker=authority==='worker';
 // A scheduled or trigger-based role can only delegate through its existing
 // registered action. External dependencies stay explicitly unresolved.
 const executable=worker&&['existing_worker_dispatch','existing_trigger_delegate','existing_subtask_delegate'].includes(role.mode);
 const phase=local?'local_check':executable?'existing_worker_only':'external_dependency';
 const result=local?(role.state==='unverified'?'evidence_unavailable':'evidence_evaluated'):
  executable?(['dispatch_failed','dependency_blocked','read_errors'].includes(role.dispatch?.state)?role.dispatch.state:role.dispatch?'dispatch_recorded':'await_existing_trigger'):
  'external_action_required';
 return {id:role.id,authority,dependency,task,phase,result,repairVerified:false};
}
module.exports={actions,taskForRole};
