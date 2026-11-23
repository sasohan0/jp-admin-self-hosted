const test = require('node:test');
const assert = require('node:assert/strict');
const {
  fetchGuildMembers,
  fetchMembersViaRest,
  gatewayRetryDelayMs,
  isGatewayMemberRateLimit,
  isGatewayMemberTimeout,
} = require('./discord-members');

test('recognizes Discord opcode 8 gateway member rate limits', () => {
  assert.equal(isGatewayMemberRateLimit({ name: 'GatewayRateLimitError' }), true);
  assert.equal(isGatewayMemberRateLimit({ message: 'Request with opcode 8 was rate limited.' }), true);
  assert.equal(isGatewayMemberRateLimit(new Error('HTTP 500')), false);
});

test('extracts and bounds Discord retry delays', () => {
  assert.equal(gatewayRetryDelayMs({ retryAfter: 27.94 }), 27940);
  assert.equal(gatewayRetryDelayMs({ message: 'Retry after 4.5 seconds.' }), 4500);
  assert.equal(gatewayRetryDelayMs({ retry_after: 90000 }), 60000);
  assert.equal(gatewayRetryDelayMs({}, 12345), 12345);
});

test('recognizes the discord.js full-member timeout', () => {
  assert.equal(isGatewayMemberTimeout(new Error("Members didn't arrive in time.")), true);
  assert.equal(isGatewayMemberTimeout({ name: 'GuildMembersTimeout' }), true);
  assert.equal(isGatewayMemberTimeout(new Error('HTTP 500')), false);
});

test('REST member fallback paginates to a complete result', async () => {
  const calls = [];
  const makeMembers = (start, count) => new Map(Array.from({ length: count }, (_, index) => {
    const id = String(start + index);
    return [id, { id }];
  }));
  const guild = {
    members: {
      async list(options) {
        calls.push(options);
        return options.after ? makeMembers(1001, 2) : makeMembers(1, 1000);
      },
    },
  };
  const members = await fetchMembersViaRest(guild);
  assert.equal(members.size, 1002);
  assert.deepEqual(calls, [{ limit: 1000 }, { limit: 1000, after: '1000' }]);
});

test('gateway member timeout self-heals through the complete REST list', async () => {
  const members = new Map([['1', { id: '1' }], ['2', { id: '2' }]]);
  const guild = {
    id: 'guild-timeout-test',
    members: {
      async fetch() { throw new Error("Members didn't arrive in time."); },
      async list() { return members; },
    },
  };
  const result = await fetchGuildMembers(guild, { force: true, timeoutMs: 5 });
  assert.equal(result.size, 2);
});

test('member refresh never treats a partial REST fallback as complete', async () => {
  const fullPage = new Map(Array.from({ length: 2 }, (_, index) => {
    const id = String(index + 1);
    return [id, { id }];
  }));
  const guild = {
    id: 'guild-partial-test',
    members: {
      async fetch() { throw new Error("Members didn't arrive in time."); },
      async list() { return fullPage; },
    },
  };
  await assert.rejects(
    fetchGuildMembers(guild, { force: true, pageSize: 2, maxPages: 1 }),
    /exceeded the safe 2-member limit/,
  );
});
