'use strict';
// Container duration may include fractional AAC padding. Bound analysis by the verified clip length,
// never admit portrait footage or materially mismatched media. Benchmark only, not publication.
function inspectBounds(media,reportedDuration){
 const duration=Number(media?.durationSeconds),width=Number(media?.width),height=Number(media?.height),reported=Number(reportedDuration);
 const facts={duration:Number.isFinite(duration)?duration:null,width:Number.isFinite(width)?width:null,height:Number.isFinite(height)?height:null,reportedDuration:Number.isFinite(reported)?reported:null};
 const fail=reason=>({ok:false,reason,...facts});
 if(![duration,width,height,reported].every(Number.isFinite)||width<=0||height<=0)return fail('invalid_media_metadata');
 if(width<320||height<180||width/height<1.6)return fail('non_landscape_or_low_resolution');
 if(reported<10||reported>60||duration<10||duration>61.5)return fail('duration_outside_supported_range');
 if(Math.abs(duration-reported)>1.5)return fail('duration_metadata_mismatch');
 return {ok:true,...facts,analysisDuration:Math.min(60,duration,reported)};
}
module.exports={inspectBounds};
