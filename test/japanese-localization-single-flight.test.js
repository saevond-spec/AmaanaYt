'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createJapaneseLocalizationWorker } = require('../src/japanese-localization-worker');

function fixture() {
  let state = {enabled:true}, starts = 0, failRead = false;
  const store = {
    async getJapaneseLocalizationAutopilotState() {
      if (failRead) { failRead = false; throw Error('simulated preflight store failure'); }
      return structuredClone(state);
    },
    async saveJapaneseLocalizationAutopilotState(next) {
      if (next.status === 'running') starts++;
      state = structuredClone(next);
    }
  };
  const worker = createJapaneseLocalizationWorker({store, youtube:{}, env:{}, logger:{}, now:()=>Date.UTC(2026,11,13,18)});
  return {worker, starts:()=>starts, failNextRead:()=>{failRead=true;}};
}
test('100 concurrent invocations enter the Japanese worker only once', async ()=>{
  const f=fixture();
  await Promise.all(Array.from({length:100},()=>f.worker.run()));
  assert.equal(f.starts(),1);
  assert.equal((await f.worker.getState()).retryAttempts,1);
});
test('initial store failure releases the lock for the next invocation', async ()=>{
  const f=fixture();
  f.failNextRead();
  await assert.rejects(f.worker.run(), /simulated preflight store failure/);
  await f.worker.run();
  assert.equal(f.starts(),1);
});
