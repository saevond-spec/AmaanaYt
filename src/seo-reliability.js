'use strict';

function providerPermissionPause(error){
  const status=Number(error?.status);
  const detail=[error?.providerCode,error?.providerMessage,error?.code,error?.message].filter(Boolean).join(' ');
  if (/\b(?:this|the|requested|specific) video\b|video access|video (?:is|was) (?:private|restricted|denied|unavailable)/i.test(detail)) return 0;
  const credentialFailure=/api[_ -]?key|credentials?|unauthenticated|invalid[_ -]?token|access[_ -]?token|service[_ -]?disabled|(?:api|project|account) (?:access|permission|authorization)|caller does not have permission/i.test(detail);
  return status===401 || status===403&&credentialFailure ? 60*60*1000 : 0;
}

function quotaCooldown(error,fallback=60*60*1000){const delay=error?.retryAfterPresent&&Number.isFinite(error.retryAfterMs)&&error.retryAfterMs>=0?error.retryAfterMs:fallback;const detail=[error?.providerCode,error?.providerMessage,error?.code,error?.message].filter(Boolean).join(' ');return /quota|resource.exhausted|insufficient.credits|billing/i.test(detail)?Math.max(delay,fallback):delay;}

function activeLiveRetryAt(error,now=Date.now()){return Number(error?.status)===425&&/livestream has not ended/i.test(String(error?.message||''))?new Date(now+6*60*60*1000).toISOString():null;}

module.exports = { providerPermissionPause, quotaCooldown, activeLiveRetryAt };
