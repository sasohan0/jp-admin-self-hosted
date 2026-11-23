const test = require('node:test');
const assert = require('node:assert/strict');

const { OUTREACH_RETRY_DELAYS_MS, outreachRetryDelay } = require('./outreach');

test('scheduled outreach recovery uses bounded progressive delays', () => {
  assert.deepEqual(OUTREACH_RETRY_DELAYS_MS, [
    5 * 60 * 1000,
    15 * 60 * 1000,
    30 * 60 * 1000,
  ]);
  assert.equal(outreachRetryDelay(1), 5 * 60 * 1000);
  assert.equal(outreachRetryDelay(2), 15 * 60 * 1000);
  assert.equal(outreachRetryDelay(3), 30 * 60 * 1000);
  assert.equal(outreachRetryDelay(99), 30 * 60 * 1000);
});
