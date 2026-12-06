'use strict';

// Silent, idempotent maintenance for channel activity. Unlike student-facing
// reports this runs every calendar day, including holidays and weekends.
const { cohorts } = require('./config');
const { runQuotaTask } = require('./quota-queue');
const { scheduleAtSettingEveryDay } = require('./runtime-schedule');
const { backfillInterviewHistory, interviewRecoveryIssues } = require('./interview');
const { backfillHistory: backfillOutreachHistory } = require('./outreach');
const { getRoster, rosterForBackfill } = require('./roster');
const { appsScriptGet, appsScriptPost } = require('./apps-script-api');

async function notifyAdmin(client, cohort, text) {
  const channel = await client.channels.fetch(cohort.channels.supervisor).catch(() => null);
  if (!channel?.isTextBased()) return;
  await channel.send({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
}

async function reconcileActivities(client, cohort) {
  const results = {};
  const failures = [];
  let rosterState;
  try {
    // One refresh supplies both history scans. Previously each scan could run
    // another full multi-tab roster write after the 60-second reuse window.
    rosterState = await rosterForBackfill(client, cohort);
  } catch (error) {
    failures.push(`roster: ${String(error.message).slice(0, 220)}`);
  }
  if (!rosterState) {
    await notifyAdmin(
      client,
      cohort,
      `❌ **10:50 PM activity reconciliation had an issue:**\n${failures.map(item => `• ${item}`).join('\n')}\nNo history was partially written. Rerun the backfill commands after checking \`!doctor post\`.`,
    );
    return { results, failures };
  }
  try {
    results.interviews = await backfillInterviewHistory(client, cohort, {
      days: 3,
      maxMessages: 1000,
      rosterState,
    });
    failures.push(...interviewRecoveryIssues(results.interviews).map(issue => `interviews: ${issue}`));
  } catch (error) {
    failures.push(`interviews: ${String(error.message).slice(0, 220)}`);
  }
  try {
    results.outreach = await backfillOutreachHistory(client, cohort, {
      days: 3,
      maxMessages: 1000,
      writeHistoricalSummary: false,
      rosterState,
    });
  } catch (error) {
    failures.push(`outreach: ${String(error.message).slice(0, 220)}`);
  }
  if (failures.length) {
    await notifyAdmin(
      client,
      cohort,
      `❌ **10:50 PM activity reconciliation had an issue:**\n${failures.map(item => `• ${item}`).join('\n')}\nRerun \`!backfillinterviews\` or \`!backfilloutreach\` in this channel.`,
    );
  }
  console.log(
    `[activity-reconcile] ${cohort.name}: interviews=${results.interviews?.recognized || 0} ` +
    `outreach=${results.outreach?.dailyEvents || 0} failures=${failures.length}`,
  );
  return { results, failures };
}

async function recoverInterviewTemplateUpdates(client, cohort) {
  const summary = await appsScriptPost(cohort, { action: 'repairInterviewSummary', guildId: cohort.guildId }, {
    idempotent: true, label: 'Interview summary repair',
  }).catch(error => {
    console.warn(`[interview-recovery] ${cohort.name}: summary repair pending: ${error.message}`);
    return null;
  });
  if (summary?.rebuilt) {
    console.log(`[interview-recovery] ${cohort.name}: summary rebuilt with ${summary.dateColumns} distinct date columns`);
  }
  const key = `interview_template_recovery_v1_${cohort.guildId}`;
  const receipt = await appsScriptGet(cohort, { action: 'getstate', k: key }, { label: 'Interview recovery checkpoint' });
  if (receipt.value) return;

  const roster = await getRoster(cohort, true);
  const result = await backfillInterviewHistory(client, cohort, {
    days: 7,
    maxMessages: 150,
    rosterState: { roster, refreshed: true },
  });
  const issues = interviewRecoveryIssues(result);
  if (issues.length) {
    await notifyAdmin(client, cohort, `⚠️ **Interview recovery** added ${result.created} event(s).\n${issues.join('\n')}\nUse \`!backfillinterviews 7 days\` to retry privately.`);
  } else {
    await appsScriptPost(cohort, {
      action: 'setState',
      k: key,
      v: JSON.stringify({ completedAt: new Date().toISOString(), added: result.created, updated: result.updated }),
    }, { idempotent: true, label: 'Interview recovery checkpoint' });
  }
  console.log(`[interview-recovery] ${cohort.name}: scanned=${result.messages} added=${result.created} repaired=${result.updated} issues=${issues.length}`);
}

module.exports = function registerActivityReconciliation(client) {
  for (const cohort of cohorts) {
    scheduleAtSettingEveryDay(
      cohort,
      'activityreconcile',
      'activityreconciletime',
      () => runQuotaTask(
        `activity-reconcile:${cohort.guildId}`,
        () => reconcileActivities(client, cohort),
      ),
    );
    if (cohort.channels.interviewUpdates) {
      const recovery = setTimeout(() => {
        void runQuotaTask(`interview-template-recovery:${cohort.guildId}`, () => recoverInterviewTemplateUpdates(client, cohort))
          .catch(error => console.error(`[interview-recovery] ${cohort.name}:`, error.message));
      }, 15_000);
      recovery.unref?.();
    }
    console.log(`[activity-reconcile] ${cohort.name}: daily calendar-day reconciliation active`);
  }
};

module.exports.reconcileActivities = reconcileActivities;
