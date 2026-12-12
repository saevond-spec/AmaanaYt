const test = require('node:test');
const assert = require('node:assert/strict');
const { seoGenerationRunLimit } = require('../src/seo-worker');

test('catalog progress cannot be starved by an entire daily generation budget', () => {
  assert.equal(seoGenerationRunLimit(200, true, true), 1);
  assert.equal(seoGenerationRunLimit(200, true, false), 8);
});

test('generation budget remains a strict upper bound', () => {
  for (let remaining = 0; remaining <= 200; remaining++) {
    for (const incomplete of [true, false]) {
      const limit = seoGenerationRunLimit(remaining, true, incomplete);
      assert.ok(limit >= 0 && limit <= remaining);
      assert.ok(limit <= (incomplete ? 1 : 8));
    }
  }
  assert.equal(seoGenerationRunLimit(-1, true, false), 0);
});

test('draft-only worker retains its existing generation capacity', () => {
  assert.equal(seoGenerationRunLimit(200, false, true), 200);
  assert.equal(seoGenerationRunLimit(200, false, false), 200);
});
