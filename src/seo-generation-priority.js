'use strict';
const {trendPrioritySql}=require('./vidiq-trend-priority');
// This is scheduling, not evidence of game events or predicted video views.
const officialSignals={observedAt:'2026-12-12T00:00:00Z',expiresAt:'2026-12-19T00:00:00Z',
 arc:{source:'https://id.embark.games/arc-raiders/support/faq/304-live-update-2-9-0',terms:['ceasefire','snowblind','flickering flames']},
 naraka:{source:'https://www.narakathegame.com/news/update/20261123/33459_1320342.html'}};
function officialSignalSql(now=Date.now()){
 if(now<Date.parse(officialSignals.observedAt)||now>=Date.parse(officialSignals.expiresAt))return '(CASE WHEN 1=1 THEN 0 END)';
 const title="(' ' || regexp_replace(lower(COALESCE(source->>'title','')), '[^a-z0-9]+', ' ', 'g') || ' ')";
 // Only rank existing public titles that already mention an official event.
 return "CASE WHEN source->>'privacyStatus'='public' AND "+title+" LIKE '% arc raiders %' AND "+title+" ~ ' (ceasefire|snowblind|flickering flames) ' THEN 1 ELSE 0 END";
}
function generationPrioritySql({marketEnabled=false,now=Date.now()}={}){
 if(!marketEnabled)return '(CASE WHEN 1=1 THEN 0 END)';
 const unattempted="CASE WHEN last_attempt_at >= date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' THEN 1 ELSE 0 END";
 const newest="CASE WHEN source->>'privacyStatus'='public' AND (source->>'publishedAt')::timestamptz BETWEEN NOW()-INTERVAL '48 hours' AND NOW()+INTERVAL '1 day' THEN 0 ELSE 1 END";
 const market=marketEnabled?trendPrioritySql(now):'(CASE WHEN 1=1 THEN 0 END)';
 const official=marketEnabled?officialSignalSql(now):'(CASE WHEN 1=1 THEN 0 END)';
 // At most one normal attempt per item before retrying a previously attempted item.
 // Protect the latest public uploads, then use grounded market signals ahead of archive recency.
 return [unattempted,newest,official+' DESC',market+' DESC'].join(', ');
}
module.exports={generationPrioritySql,officialSignalSql,officialSignals};
