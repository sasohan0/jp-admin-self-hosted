'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { finishTermination } = require('./moderation');
const { createRuntimeHealth } = require('./runtime-health');
const { runIfDue } = require('./runtime-schedule');
const { rankWeeklyTopStudents } = require('./weekly-ranking');
const { buildRtbrPayload } = require('./rtbr');
const { createActivationRecovery } = require('./intake-activation-recovery');

test('announcement and audit failures after a successful kick never reactivate the student', async () => {
  const steps = [];
  const outcome = await finishTermination({
    kick: async () => steps.push('kick'), confirmMembership: async () => 'present',
    rollback: async () => steps.push('rollback'), pause: async () => steps.push('pause'),
    finalize: async () => false, save: async () => { throw new Error('write unavailable'); },
  });
  assert.deepEqual(steps, ['kick']);
  assert.deepEqual(outcome, { noticesPending: true, historyPending: true });
});

test('an ambiguous kick result rolls back only when Discord confirms the member remains', async () => {
  for (const membership of ['present', 'removed', 'unknown']) {
    const steps = [];
    const run = finishTermination({
      kick: async () => { throw new Error('Discord request failed'); }, confirmMembership: async () => membership,
      rollback: async () => steps.push('rollback'), pause: async () => steps.push('pause'),
      finalize: async () => steps.push('finalized'), save: async () => steps.push('saved'),
    });
    if (membership === 'removed') await run;
    else await assert.rejects(run);
    assert.deepEqual(steps, { present: ['rollback', 'pause'], removed: ['finalized', 'saved'], unknown: ['pause'] }[membership]);
  }
});

test('RTBR still produces an activity board when every interview is pending', () => {
  const ranked = rankWeeklyTopStudents([
    { name: 'Active student', attendance: 3, jobs: 30 }, { name: 'No recorded activity' },
  ]);
  assert.equal(ranked.length, 1);
  const { description } = buildRtbrPayload(ranked, { unassessed: 2 }).embeds[0];
  assert.match(description, /Active student[\s\S]+Interview pending/);
  assert.doesNotMatch(description, /Interview (?:0|null)\/60|No recorded activity/);
});

test('an interrupted report only replays if safe and completed runs survive a schedule change', async () => {
  const cohort = { guildId: 'recorded-test', timezone: 'Asia/Dhaka' };
  const now = new Date('2026-08-06T14:12:00.000Z');
  let value = JSON.stringify({ date: '2026-08-06', status: 'running', at: now.getTime() - 600000 });
  let calls = 0;
  const options = { durable: true, graceMinutes: 30, journal: { load: async () => value, save: async next => { value = next; } } };
  assert.equal(await runIfDue(cohort, 'weekly', '20:00', async () => { calls++; }, now, options), false);
  assert.equal(await runIfDue(cohort, 'weekly', '20:01', async () => { calls++; }, now, { ...options, replaySafe: true }), true);
  assert.equal(JSON.parse(value).status, 'done');
  assert.equal(await runIfDue(cohort, 'weekly', '20:02', async () => { calls++; }, now, { ...options, replaySafe: true }), false);
  assert.equal(calls, 1);
});

test('readiness requires both Discord connection and ready features', () => {
  const health = createRuntimeHealth();
  health.update({ features: { status: 'backend_checks_pending' }, expectedOnline: true });
  health.markReady();
  assert.equal(health.snapshot().discord.ready, true);
  assert.equal(health.snapshot().ok, false);
  assert.equal(health.snapshot().status, 'backend_checks_pending');
  health.update({ features: { status: 'ready' } });
  assert.equal(health.snapshot().ok, true);
});

test('intake recovery activates present students, leaves nonmembers pending, and preserves conflicts for private review', async () => {
  const rows = ['present', 'absent', 'conflict'].map(discordId => ({ discordId, submissionId: `id-${discordId}`,
    answers: { name: 'Test Student', enrollmentemail: 'test@example.invalid', phone: '01700123456', region: 'Sylhet' } }));
  const writes = [];
  const recover = createActivationRecovery({
    load: async () => rows,
    member: async (_, id) => id === 'absent' ? null : { id, user: { username: 'student' } },
    post: async (_, body) => {
      writes.push(body);
      if (body.discordId === 'conflict') throw Object.assign(new Error('contact conflict'), { applicationCode: 'PROFILE_REVIEW' });
      return { saved: true };
    },
    clear: () => {},
  });
  assert.deepEqual(await recover({ guildId: 'test-cohort', supervisorIds: [] }, {}), {
    found: 3, recovered: 1, review: 1, waiting: 1, failed: 0,
  });
  assert.deepEqual(writes.map(write => [write.intakeSubmissionId || write.submissionId, write.joinState]), [
    ['id-present', undefined], ['id-present', 'complete'], ['id-conflict', undefined], ['id-conflict', 'review'],
  ]);
});
