'use strict';

// A durable outbox lives on each onboarding record, not on a timer or OAuth
// session. A failed attempt never clears it; recovery touches only pending IDs.
const { cohorts } = require('./config');
const { clearCache } = require('./roster');

function createIntakeRoleRecovery(deps) {
  const inFlight = new Map();
  async function reconcile(cohort, userId) {
    const id = String(userId);
    if ((cohort.supervisorIds || []).includes(id)) return { skipped: true };
    const key = `${cohort.guildId}:${id}`;
    if (inFlight.has(key)) return inFlight.get(key);
    const task = (async () => {
      let record = await deps.loadRecord(cohort, id);
      if (record.roleSyncPending !== true) {
        record = await deps.saveRecord(cohort, { ...record, roleSyncPending: true });
      }
      const guild = await deps.getGuild(cohort);
      const member = await guild.members.fetch(id);
      // Attempt the two independent projections even if either fails.
      const outcomes = await Promise.allSettled([
        deps.profile(cohort, member, record),
        deps.status(cohort, id, guild),
      ]);
      const failed = outcomes.find(item => item.status === 'rejected');
      if (failed) throw failed.reason;
      const latest = await deps.loadRecord(cohort, id);
      if (latest.updatedAt !== record.updatedAt) return { pending: true };
      await deps.saveRecord(cohort, { ...latest, roleSyncPending: false });
      return { repaired: true };
    })();
    inFlight.set(key, task);
    try { return await task; }
    finally { if (inFlight.get(key) === task) inFlight.delete(key); }
  }
  async function recover(cohort) {
    const records = await deps.loadRecords(cohort);
    const pending = records.filter(record => record.roleSyncPending === true).slice(0, 25);
    const result = { pending: pending.length, repaired: 0, failed: 0 };
    for (const record of pending) {
      try { if ((await reconcile(cohort, record.userId)).repaired) result.repaired++; }
      catch { result.failed++; }
    }
    return result;
  }
  return { reconcile, recover };
}

function registerIntakeRoleRecovery(client) {
  if (client.__jpIntakeRoleRecovery) return client.__jpIntakeRoleRecovery;
  const onboarding = require('./onboarding');
  const worker = createIntakeRoleRecovery({
    loadRecord: onboarding.loadRecord,
    saveRecord: onboarding.saveRecord,
    loadRecords: onboarding.loadAllRecords,
    getGuild: cohort => client.guilds.fetch(cohort.guildId),
    profile: onboarding.reconcileProfileRoles,
    status: async (cohort, id, guild) => {
      clearCache(cohort);
      const result = await require('./student-access').syncStatusRolesForIds(client, cohort, [id], { guild, forceRoster: true });
      if (result.failed.length || result.missing.length) throw new Error('Intake status role is still pending; check !doctor roster and !checkperms');
    },
  });
  client.__jpIntakeRoleRecovery = worker;
  let running = false;
  const recover = async () => {
    if (running || !client.isReady()) return;
    running = true;
    try {
      for (const cohort of cohorts) {
        try {
          const result = await worker.recover(cohort);
          if (result.pending) console.log(`[intake-roles] ${cohort.name}: repaired ${result.repaired}; pending failures ${result.failed}`);
        } catch (error) { console.error(`[intake-roles] ${cohort.name}: ${error.message}`); }
      }
    } finally { running = false; }
  };
  if (client.isReady()) void recover();
  else client.once('clientReady', recover);
  const timer = setInterval(recover, 5 * 60 * 1000);
  timer.unref?.();
  return worker;
}

module.exports = registerIntakeRoleRecovery;
module.exports.createIntakeRoleRecovery = createIntakeRoleRecovery;
