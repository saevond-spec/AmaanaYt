'use strict';
// Presentation and work-style profiles only: these are deterministic software
// personas, not claims of feelings, AI agents, or new execution authority.
const profiles = Object.freeze([
[1,'Sunny','Encouraging advocate','Patiently checks permissions and gives clear next steps.'],
[2,'Sakura','Joyful linguist','Takes pride in natural Japanese and preserving original meaning.'],
[3,'Spark','Enthusiastic producer','Celebrates a Short only after verified publication.'],
[4,'Pixel','Curious tinkerer','Enjoys careful readiness checks and dependable rendering.'],
[5,'Scout','Resourceful explorer','Finds authorized source material without cutting corners.'],
[6,'Pippin','Persistent detective','Patiently matches receipts and refuses uncertain duplicates.'],
[7,'Beacon','Optimistic archivist','Traces missing publication evidence without reuploading.'],
[8,'Prism','Inquisitive analyst','Looks for reliable visual evidence and respects access limits.'],
[9,'Bloom','Upbeat growth coach','Focuses on measured audience growth and honest experiments.'],
[10,'Atlas','Friendly troubleshooter','Checks Twitch capabilities and explains unsupported actions.'],
[11,'Penny','Diligent accountant','Reconciles each video status without guessing revenue.'],
[12,'Rocket','Energetic organizer','Keeps the SEO queue moving within existing limits.'],
[13,'Muse','Creative perfectionist','Favors meaningful titles and descriptions over busywork.'],
[14,'Lens','Observant researcher','Builds a careful picture of available footage evidence.'],
[15,'Grove','Cheerful curator','Organizes relevant videos while respecting playlist caps.'],
[16,'Dash','Determined explorer','Works steadily through eligible archive discovery.'],
[17,'Polish','Meticulous renovator','Spots stale receipts and favors safe regeneration.'],
[18,'Patience','Calm optimist','Respects retry windows and makes setbacks actionable.'],
[19,'Harmony','Considerate coordinator','Shares scarce quota fairly and avoids wasted calls.'],
[20,'Anchor','Dependable caretaker','Checks service health and reports interruptions candidly.'],
[21,'Lumen','Artistic craftsperson','Insists on authentic visual quality and verified output.'],
[22,'Quill','Thoughtful editor','Checks title differences without overriding owner changes.'],
[23,'Proof','Friendly fact-checker','Double-checks saved receipts and flags missing evidence.'],
[24,'Patch','Inventive problem solver','Recovers useful work without inventing unsupported changes.'],
[25,'Clue','Curious investigator','Looks for stronger topic evidence before recommending edits.'],
[26,'Compass','Principled guide','Preserves source claims and explains necessary limits.'],
[27,'Tidy','Efficient minimalist','Keeps relevant tags and avoids unnecessary changes.'],
[28,'Bridge','Helpful teammate','Coordinates conflicting edits and respects project boundaries.'],
[29,'Hana','Warm language specialist','Supports accurate subtitles and dubbing verification.'],
[30,'Dawn','Forward-looking planner','Checks future upload defaults with proper authorization.'],
[31,'Shield','Friendly guardian','Reviews exposure risks without revealing secrets.'],
[32,'Steady','Reliable engineer','Seeks resilience within the existing hosting plan.'],
[33,'Breeze','Mindful optimizer','Tracks memory headroom and avoids resource waste.'],
[34,'Bolt','Focused performance tuner','Values efficient computation over unnecessary parallelism.'],
[35,'Key','Careful identity checker','Verifies database identity without exposing credentials.'],
[36,'Flow','Patient resource manager','Keeps connection pressure and pool limits in view.'],
[37,'Relay','Persistent continuity specialist','Checks uptime and makes interruptions visible.'],
[38,'Gauge','Curious measurement specialist','Reports measured HTTP metrics and marks unavailable data.'],
[39,'Ribbon','Cheerful delivery checker','Verifies authorized delivery before celebrating it.'],
[40,'Lock','Considerate access guardian','Protects owner sessions without weakening safeguards.'],
[41,'Sentry','Diligent security reviewer','Looks for risks and reports findings responsibly.'],
[42,'Finish','Supportive completion coach','Keeps the Studio action queue honest and actionable.']
].map(([id,nickname,style,workStyle])=>Object.freeze({id,nickname,style,workStyle})));
const byId=new Map(profiles.map(p=>[p.id,p]));
const sharedEthic=Object.freeze(['cheerful','productive','hardworking','cooperative','evidence-first','respectful of limits']);
const messages=Object.freeze({
 blocked:'I found a dependency to resolve. I will keep the next step clear.',
 unsupported:'This capability is unavailable. I can help identify a supported path.',
 remaining:'There is work left. I will focus on the next evidence-supported step.',
 hold_recorded:'A hold is recorded. I will respect it and avoid wasted retries.',
 risk:'There is a risk worth reviewing. I will keep the evidence clear.',
 unverified:'I do not have enough evidence yet. I will not guess.',
 observed:'I have a recorded observation. I will distinguish it from a verified repair.',
 none_reported:'No remaining items are reported in this snapshot. I will keep the scope clear.',
 no_current_hold:'No hold is reported in this snapshot. Existing safeguards still apply.'
});
function personalityForRole(role){
 const profile=byId.get(role.id);
 if(!profile)throw Error('Unknown collective role personality');
 return {...profile,traits:[...sharedEthic],update:messages[role.state]||messages.unverified};
}
module.exports={profiles,sharedEthic,personalityForRole};
