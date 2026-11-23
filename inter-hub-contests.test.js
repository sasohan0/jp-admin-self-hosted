'use strict';

const assert = require('node:assert');
const {
  buildLeaderboard,
  contestIsOpen,
  finalScore,
  parseContestCommand,
  parseContestWindow,
  parseDeliverableCriteria,
  parseTypeAndTargets,
} = require('./inter-hub-contests');

assert.deepStrictEqual(parseTypeAndTargets('quiz | all'), { type: 'quiz', targets: ['all'] });
assert.deepStrictEqual(parseTypeAndTargets('mini project | dhaka, remote'), {
  type: 'project', targets: ['dhaka', 'remote'],
});
assert.strictEqual(parseTypeAndTargets('unknown | all'), null);

assert.deepStrictEqual(parseDeliverableCriteria('Deliverable: Working demo\nCriteria: Accuracy 60, explanation 40'), {
  deliverable: 'Working demo', criteria: 'Accuracy 60, explanation 40',
});
assert.strictEqual(parseDeliverableCriteria('Working demo only'), null);

const now = new Date('2026-09-15T12:00:00.000Z');
assert.deepStrictEqual(parseContestWindow('2h', 'Asia/Dhaka', now), {
  startsAt: '2026-09-15T12:00:00.000Z', endsAt: '2026-09-15T14:00:00.000Z',
});
assert.deepStrictEqual(parseContestWindow('2026-09-16 09:00 to 2026-09-16 11:30', 'Asia/Dhaka', now), {
  startsAt: '2026-09-16T03:00:00.000Z', endsAt: '2026-09-16T05:30:00.000Z',
});
assert.deepStrictEqual(parseContestWindow('20:00 to 22:00', 'Asia/Dhaka', now), {
  startsAt: '2026-09-15T14:00:00.000Z', endsAt: '2026-09-15T16:00:00.000Z',
});
assert.strictEqual(parseContestWindow('2m', 'Asia/Dhaka', now), null);
assert.strictEqual(parseContestWindow('31d', 'Asia/Dhaka', now), null);

assert.deepStrictEqual(parseContestCommand('!contest close confirm'), { action: 'close' });
assert.deepStrictEqual(parseContestCommand('!contest score <@123456789012345678> 87 | Good reasoning'), {
  action: 'score', userId: '123456789012345678', score: 87, note: 'Good reasoning',
});
assert.deepStrictEqual(parseContestCommand('!contest submission 123456789012345678'), {
  action: 'submission', userId: '123456789012345678',
});
assert.strictEqual(parseContestCommand('!regional status'), null);

assert.strictEqual(finalScore({ autoScore: 71, manualScore: 88 }), 88);
assert.strictEqual(finalScore({ autoScore: 71 }), 71);
assert.strictEqual(finalScore({ autoScore: null, manualScore: null }), null);
assert.strictEqual(finalScore({}), null);
assert.strictEqual(contestIsOpen({
  status: 'open', startsAt: '2026-09-15T11:00:00Z', endsAt: '2026-09-15T13:00:00Z',
}, now.getTime()), true);

const board = buildLeaderboard([
  { userId: '1', hubLabel: 'Dhaka', autoScore: 90 },
  { userId: '2', hubLabel: 'Dhaka', autoScore: 70 },
  { userId: '3', hubLabel: 'Sylhet', autoScore: 85 },
  { userId: '4', hubLabel: 'Sylhet' },
]);
assert.deepStrictEqual(board.hubs, [
  { hub: 'Sylhet', score: 85, entries: 1 },
  { hub: 'Dhaka', score: 80, entries: 2 },
]);
assert.deepStrictEqual(board.candidates.map(item => item.userId), ['1', '3', '2']);

console.log('inter-hub contest tests passed');
