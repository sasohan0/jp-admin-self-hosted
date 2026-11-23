const test = require('node:test');
const assert = require('node:assert/strict');
const { createIntakeRoleRecovery } = require('./intake-role-recovery');

function fixture(options = {}) {
  let record = { userId: 'student', updatedAt: 'one', roleSyncPending: true };
  const calls = [];
  const worker = createIntakeRoleRecovery({
    loadRecord: async () => ({ ...record }),
    loadRecords: async () => [{ ...record }, { userId: 'unrelated' }],
    saveRecord: async (_c, value) => { record = { ...value }; return record; },
    getGuild: async () => ({ members: { fetch: async () => ({ id: 'student' }) } }),
    profile: async () => { calls.push('profile'); if (options.profileError) throw new Error('role hierarchy'); },
    status: async () => { calls.push('status'); if (options.statusError) throw new Error('backend'); if (options.changed) record.updatedAt = 'two'; },
  });
  return { worker, calls, record: () => record };
}
const cohort = { guildId: 'guild', supervisorIds: ['mentor'] };

test('pending intake repairs both projections and clears only a successful durable item', async () => {
  const f = fixture();
  assert.deepEqual(await f.worker.recover(cohort), { pending: 1, repaired: 1, failed: 0 });
  assert.deepEqual(f.calls.sort(), ['profile', 'status']);
  assert.equal(f.record().roleSyncPending, false);
});

test('a failed profile projection still repairs status and remains pending', async () => {
  const f = fixture({ profileError: true });
  assert.equal((await f.worker.recover(cohort)).failed, 1);
  assert.deepEqual(f.calls.sort(), ['profile', 'status']);
  assert.equal(f.record().roleSyncPending, true);
});

test('a failed status projection cannot mark an intake synchronized', async () => {
  const f = fixture({ statusError: true });
  await assert.rejects(f.worker.reconcile(cohort, 'student'), /backend/);
  assert.equal(f.record().roleSyncPending, true);
});

test('a newer form submission is never overwritten by a stale repair', async () => {
  const f = fixture({ changed: true });
  assert.deepEqual(await f.worker.reconcile(cohort, 'student'), { pending: true });
  assert.equal(f.record().updatedAt, 'two');
  assert.equal(f.record().roleSyncPending, true);
});

test('concurrent intake callbacks coalesce and supervisors never get student roles', async () => {
  const f = fixture();
  await Promise.all([f.worker.reconcile(cohort, 'student'), f.worker.reconcile(cohort, 'student')]);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(await f.worker.reconcile(cohort, 'mentor'), { skipped: true });
  assert.equal(f.calls.length, 2);
});
