const {test}=require('node:test');
const assert=require('node:assert/strict');
const {providerPermissionPause,quotaCooldown,activeLiveRetryAt}=require('../src/seo-reliability');
test('provider permissions pause globally without treating per-video 404 as global',()=>{assert.equal(providerPermissionPause({status:403}),3600000);assert.equal(providerPermissionPause({status:401}),3600000);assert.equal(providerPermissionPause({status:404}),0);});
test('quota exhaustion applies a minimum cooldown and respects longer Retry-After',()=>{assert.equal(quotaCooldown({providerCode:'RESOURCE_EXHAUSTED',retryAfterPresent:true,retryAfterMs:1000}),3600000);assert.equal(quotaCooldown({retryAfterPresent:true,retryAfterMs:7200000}),7200000);});
test('active live publishing receives a bounded six hour hold',()=>{assert.equal(activeLiveRetryAt({status:425,message:'Livestream has not ended'},0),'1970-01-01T06:00:00.000Z');assert.equal(activeLiveRetryAt({status:425,message:'other'},0),null);});
