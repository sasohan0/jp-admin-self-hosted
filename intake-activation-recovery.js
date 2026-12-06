'use strict';

const { appsScriptGet, appsScriptPost } = require('./apps-script-api');
const { onboardingAnswers } = require('./intake-schema');
const { needsProfileReview } = require('./intake-profile-flow');
const { clearCache } = require('./roster');

const requests = new Map();

function profilePayload(cohort, member, application) {
  const answers = application.answers || {};
  const onboarding = onboardingAnswers({
    ...answers, genderPreference: answers.genderpreference, studyStage: answers.studystage,
    jobFocus: answers.jobfocus, englishCommunication: answers.englishcommunication, projectTypes: answers.projecttypes,
  });
  if (!answers.name || !answers.enrollmentemail || !answers.phone || !answers.region ||
      (onboarding.division === 'Dhaka' && !onboarding.subregion)) return null;
  return {
    action: 'submitStudentProfile', guildId: cohort.guildId, intakeSubmissionId: application.submissionId,
    discordId: member.id, username: member.user.username, displayName: member.displayName,
    fields: { name: answers.name, email: answers.enrollmentemail, phone: answers.phone,
      region: answers.region, subregion: onboarding.subregion },
    onboarding,
  };
}

function createActivationRecovery(deps) {
  const cursor = new Map();
  async function recoverOne(cohort, guild, row) {
    const member = await deps.member(guild, row.discordId);
    if (!member || member.user.bot || cohort.supervisorIds.includes(member.id)) return 'waiting';
    const profile = profilePayload(cohort, member, row);
    const status = (statusText, detail, joinState) => deps.post(cohort, {
      action: 'updateIntakeApplicationStatus', submissionId: row.submissionId,
      guildId: cohort.guildId, status: statusText, detail, joinState,
    });
    if (!profile) {
      await status('MENTOR REVIEW · CONTACT DETAILS', 'Saved intake is missing required contact information', 'review');
      return 'review';
    }
    try {
      const saved = await deps.post(cohort, profile);
      if (!saved.saved || saved.remainingMissing?.length) return 'waiting';
    } catch (error) {
      if (error.applicationCode === 'INTAKE_SUPERSEDED') return 'waiting';
      if (!needsProfileReview(error)) throw error;
      await status('MENTOR REVIEW · CONTACT DETAILS', 'Private identity check required', 'review');
      return 'review';
    }
    deps.clear(cohort);
    await status('ALREADY MEMBER · ROLE REPAIR PENDING', 'Verified contact profile recovered; role synchronization queued', 'complete');
    return 'recovered';
  }

  return async (cohort, guild, discordId = '') => {
    const key = cohort.guildId;
    const prior = requests.get(key);
    if (prior && !discordId) return prior;
    const task = (async () => {
      if (prior) await prior.catch(() => {});
      const rows = await deps.load(cohort, discordId);
      const offset = discordId ? 0 : (cursor.get(key) || 0) % Math.max(1, rows.length);
      const selected = rows.slice(offset, offset + 10);
      if (!discordId) cursor.set(key, offset + selected.length);
      const summary = { found: rows.length, recovered: 0, review: 0, waiting: 0, failed: 0 };
      for (const row of selected) {
        try { summary[await recoverOne(cohort, guild, row)]++; }
        catch { summary.failed++; }
      }
      return summary;
    })();
    requests.set(key, task);
    try { return await task; }
    finally { if (requests.get(key) === task) requests.delete(key); }
  };
}

const recoverIntake = createActivationRecovery({
  member: async (guild, user) => guild.members.fetch({ user, force: true }).catch(error => {
    if (Number(error.code) === 10007) return null;
    throw error;
  }),
  post: (cohort, body) => appsScriptPost(cohort, body, {
    idempotent: true, attempts: 2, timeoutMs: 90000, label: 'Intake profile recovery',
  }),
  load: async (cohort, discordId) => {
    const result = await appsScriptGet(cohort, { action: 'pendingintakeprofiles', guildId: cohort.guildId, discordId }, {
      attempts: 2, label: 'Pending intake recovery read',
    });
    return Array.isArray(result.profiles) ? result.profiles : [];
  },
  clear: clearCache,
});

module.exports = { createActivationRecovery, recoverIntake };
