'use strict';

function providerPermissionPause(error){const status=Number(error?.status);return [401,403].includes(status)?60*60*1000:0;}

function quotaCooldown(error,fallback=60*60*1000){const delay=error?.retryAfterPresent&&Number.isFinite(error.retryAfterMs)&&error.retryAfterMs>=0?error.retryAfterMs:fallback;const detail=[error?.providerCode,error?.providerMessage,error?.code,error?.message].filter(Boolean).join(' ');return /quota|resource.exhausted|insufficient.credits|billing/i.test(detail)?Math.max(delay,fallback):Math.max(delay,60_000);}

function activeLiveRetryAt(error,now=Date.now()){return Number(error?.status)===425&&/livestream has not ended/i.test(String(error?.message||''))?new Date(now+6*60*60*1000).toISOString():null;}

module.exports = { providerPermissionPause, quotaCooldown, activeLiveRetryAt };
