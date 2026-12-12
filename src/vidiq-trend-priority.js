'use strict';
// Dated, manually observed vidIQ estimates. No network calls, no automatic credit spending.
// These rules rank existing source titles; they do not generate claims or tags.
const snapshot={source:'vidIQ',observedAt:'2026-12-12',expiresAt:'2026-12-19T00:00:00Z',
 rows:[
 {keyword:'arc raiders gameplay',volume:235125,competition:51,game:'arc raiders',type:'gameplay'},
 {keyword:'arc raiders pvp',volume:177196,competition:44,game:'arc raiders',type:'pvp|clutch|duel|[0-9]+v[0-9]+'},
 {keyword:'arc raiders guide',volume:182529,competition:44,game:'arc raiders',type:'guide|tutorial|tips'},
 {keyword:'naraka bladepoint gameplay',volume:75283,competition:27,game:'naraka bladepoint',type:'gameplay'},
 {keyword:'naraka bladepoint guide',volume:17062,competition:25,game:'naraka bladepoint',type:'guide|tutorial|tips'},
 {keyword:'naraka bladepoint highlights',volume:4932,competition:12,game:'naraka bladepoint',type:'highlight|highlights'}
 ]};
const score=row=>Math.round(100*Math.log10(1+row.volume)*(1-row.competition/100));
function activeRows(now=Date.now()){
 if(now<Date.parse(snapshot.observedAt)||now>=Date.parse(snapshot.expiresAt))return [];
 return snapshot.rows.map(row=>({...row,priority:score(row)}));
}
// Static patterns only, never interpolate source titles or external arbitrary strings.
function trendPrioritySql(now=Date.now()){
 const rows=activeRows(now);
 if(!rows.length)return '(CASE WHEN 1=1 THEN 0 END)';
 const title="(' ' || regexp_replace(lower(COALESCE(source->>'title','')), '[^a-z0-9]+', ' ', 'g') || ' ')";
 return "CASE WHEN source->>'privacyStatus'='public' THEN GREATEST(0,"+rows.map(row=>
 "CASE WHEN "+title+" LIKE '% "+row.game+" %' AND "+title+" ~ ' ("+row.type+") ' THEN "+row.priority+" ELSE 0 END").join(',')+") ELSE 0 END";
}
module.exports={snapshot,activeRows,trendPrioritySql};
