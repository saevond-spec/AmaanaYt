'use strict';
// A monotonic grant ledger. Pure transition used under a database transaction lock.
function recoveryAdmission(previous,grantAt,now,intervalMs,maxAttempts){
 if(!Number.isSafeInteger(grantAt)||!Number.isSafeInteger(now)||grantAt>now||now-grantAt>86400000||!Number.isSafeInteger(intervalMs)||intervalMs<60000||!Number.isSafeInteger(maxAttempts)||maxAttempts<1||maxAttempts>10)throw Error('Invalid Shorts recovery admission');
 if(previous!==null&&previous!==undefined){
  if(!Number.isSafeInteger(previous.grantAt)||!Number.isSafeInteger(previous.attempts)||previous.attempts<1||!Number.isSafeInteger(previous.nextAt))throw Error('Invalid recovery ledger');
  if(previous.grantAt>grantAt)return {state:'superseded'};
  if(previous.grantAt===grantAt){
   if(previous.attempts>=maxAttempts)return {state:'manual_review'};
   if(now<previous.nextAt)return {state:'cooldown'};
  }
 }
 const attempts=previous?.grantAt===grantAt?previous.attempts+1:1;
 return {state:'admitted',next:{grantAt,attempts,nextAt:now+intervalMs}};
}
module.exports={recoveryAdmission};
