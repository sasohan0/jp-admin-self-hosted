'use strict';

const crypto = require('node:crypto');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  PermissionFlagsBits,
} = require('discord.js');
const { cohorts } = require('./config');
const { appsScriptGet, appsScriptPost } = require('./apps-script-api');
const { getAttendanceWarningState, setStudentsActive, setStudentsInactive } = require('./exclude');
const { getRoster, isExcluded } = require('./roster');
const { ensureStandardChannel } = require('./setup-command');
const { getNumber, getSetting } = require('./settings');
const { parseSchedule } = require('./weekly-targets');
const {
  calendarDecision,
  dateKeyInZone,
  loadWorkCalendar,
  shiftDateKey,
} = require('./work-calendar');

const EVIDENCE_DAYS = 28;
const CONFIRM_TTL_MS = 15 * 60 * 1000;
const HISTORY_LIMIT = 20;
const HISTORY_MAX_BYTES = 8000;
const pending = new Map();
const historyWrites = new Map();

function parseTerminateCommand(content) {
  const text = String(content || '').trim();
  if (/^!terminationhistory$/i.test(text)) return { action: 'history' };
  const match = text.match(/^!terminate\s+(?:<@!?(\d{15,22})>|(\d{15,22}))\s+([\s\S]+)$/i);
  if (!match) return /^!terminate(?:\s|$)/i.test(text) ? { action: 'help' } : null;
  return {
    action: 'terminate',
    discordId: match[1] || match[2],
    reason: match[3].replace(/\s+/g, ' ').trim().slice(0, 500),
  };
}

function dateKeys(start, end) {
  const keys = [];
  for (let key = start; key <= end; key = shiftDateKey(key, 1)) keys.push(key);
  return keys;
}

function scheduledKeys(start, end, rawSchedule, calendar) {
  const allowed = parseSchedule(rawSchedule);
  return dateKeys(start, end).filter(key => {
    const decision = calendarDecision(calendar, key);
    const day = new Date(`${key}T00:00:00Z`).getUTCDay();
    const weeklyAllowed = !allowed || allowed.has(day);
    return decision.working && (decision.source === 'override' || weeklyAllowed);
  });
}

function activeDates(performance) {
  const keys = new Set();
  for (const field of ['jobDays', 'outreachDays', 'workshopDays', 'communicationDays']) {
    for (const [key, value] of Object.entries(performance?.[field] || {})) {
      if (Number(value) > 0) keys.add(key);
    }
  }
  return [...keys].sort();
}

function summarizeEvidence(input) {
  const performance = input.performance || {};
  const absence = input.absence || {};
  const jobTarget = Math.max(1, Number(input.jobTarget) || 1);
  const jobDays = performance.jobDays || {};
  const gapDates = (input.scheduledJobKeys || []).filter(key => (Number(jobDays[key]) || 0) < jobTarget);
  const active = activeDates(performance);
  return {
    periodStart: input.start,
    periodEnd: input.end,
    activeDays: active.length,
    lastActiveDate: active.at(-1) || '',
    applications: Number(performance.jobs) || 0,
    applicationGapDays: gapDates.length,
    applicationGapDates: gapDates.slice(-10),
    outreach: Number(performance.outreach) || 0,
    interviews: Number(performance.interviews) || 0,
    workshops: Number(performance.workshops) || 0,
    questions: Number(performance.questionAnswers) || 0,
    communication: Number(performance.communicationPractices) || 0,
    absences: Number(absence.absentDays) || 0,
    longestAbsenceStreak: Number(absence.longestStreak) || 0,
    absenceDates: (absence.absentDates || []).slice(-10),
    recordedSessions: Number(input.recordedSessions) || 0,
    warningCount: Math.max(0, Number(input.warningCount) || 0),
  };
}

async function collectTerminationEvidence(cohort, discordId) {
  const roster = await getRoster(cohort, true);
  const student = roster.find(item => String(item.discordId || '') === String(discordId));
  if (!student) throw new Error('Target is not linked to a student record in this cohort');
  if (student.status === 'hired' || student.status === 'left') {
    throw new Error(`Target cannot be terminated because their saved status is ${student.status}`);
  }
  const end = dateKeyInZone(cohort.timezone);
  const start = shiftDateKey(end, -(EVIDENCE_DAYS - 1));
  const [performanceData, absenceData, warningState, jobTarget, rawSchedule, calendar] = await Promise.all([
    appsScriptGet(cohort, { action: 'performance', start, end, email: student.email }, { label: 'Termination performance evidence' }),
    appsScriptGet(cohort, { action: 'absences', start, end, guildId: cohort.guildId, includeExcluded: 1 }, { label: 'Termination absence evidence' }),
    getAttendanceWarningState(cohort),
    getNumber(cohort, 'jobstarget'),
    getSetting(cohort, 'sched_jobs'),
    loadWorkCalendar(cohort),
  ]);
  const performance = performanceData.students?.find(item => item.email === student.email) || {};
  const absence = absenceData.students?.find(item => String(item.discordId || '') === String(discordId)) || {};
  return {
    student,
    wasAlreadyInactive: isExcluded(cohort, student),
    evidence: summarizeEvidence({
      performance,
      absence,
      warningCount: warningState?.[discordId]?.count,
      jobTarget,
      scheduledJobKeys: scheduledKeys(start, end, rawSchedule, calendar),
      recordedSessions: absenceData.recordedSessions?.length,
      start,
      end,
    }),
  };
}

function evidenceLines(evidence) {
  return [
    `Tracked active days: **${evidence.activeDays}**${evidence.lastActiveDate ? ` · last ${evidence.lastActiveDate}` : ''}`,
    `Applications: **${evidence.applications}** · below-target working days: **${evidence.applicationGapDays}**${evidence.applicationGapDates.length ? ` (${evidence.applicationGapDates.join(', ')})` : ''}`,
    `Attendance: **${evidence.absences} absence(s)** across ${evidence.recordedSessions} recorded session(s) · longest streak **${evidence.longestAbsenceStreak}**${evidence.absenceDates.length ? ` (${evidence.absenceDates.join(', ')})` : ''}`,
    `Other recorded activity: outreach **${evidence.outreach}** · interviews **${evidence.interviews}** · workshops **${evidence.workshops}** · questions/tasks **${evidence.questions}** · communication **${evidence.communication}**`,
    `Attendance warnings: **${evidence.warningCount}/3**`,
  ];
}

function terminationEmbed(record, status = 'pending') {
  const final = status === 'removed';
  const paused = status === 'paused';
  return new EmbedBuilder()
    .setTitle(`${final ? '🚫' : paused ? '⚠️' : '⏳'} Student Termination — ${record.cohortName}`)
    .setColor(final ? 0xc0392b : paused ? 0xf1c40f : 0xe67e22)
    .setDescription([
      `**Student:** ${record.studentName} (${record.username})`,
      `**Mentor-stated cause:** ${record.reason}`,
      `**Evidence period:** ${record.evidence.periodStart} to ${record.evidence.periodEnd}`,
      '',
      ...evidenceLines(record.evidence),
      '',
      final
        ? '**Status:** Removed from the server. Their historical records were preserved.'
        : paused
          ? '**Status:** Removal was paused because a safety check failed. A mentor is reviewing it.'
          : '**Status:** The decision has been announced; removal is now being completed.',
    ].join('\n').slice(0, 4096))
    .setFooter({ text: `Audit ID ${record.id} · Evidence is factual Sheet activity, not passive online time.` })
    .setTimestamp(new Date(record.createdAt));
}

function historyKey(cohort) {
  return `termination_history_v1_${cohort.guildId}`;
}

async function loadHistory(cohort) {
  const data = await appsScriptGet(cohort, { action: 'getstate', k: historyKey(cohort) }, { label: 'Termination history read' });
  try {
    const parsed = JSON.parse(String(data.value || '[]'));
    return Array.isArray(parsed) ? parsed.slice(-HISTORY_LIMIT) : [];
  } catch { return []; }
}

async function writeHistory(cohort, record) {
  const history = (await loadHistory(cohort)).filter(item => item.id !== record.id);
  history.push(record);
  let saved = history.slice(-HISTORY_LIMIT);
  while (saved.length > 1 && Buffer.byteLength(JSON.stringify(saved), 'utf8') > HISTORY_MAX_BYTES) saved.shift();
  await appsScriptPost(cohort, {
    action: 'setState', k: historyKey(cohort), v: JSON.stringify(saved),
  }, { idempotent: true, label: 'Termination history write' });
}

function saveHistory(cohort, record) {
  const key = cohort.guildId;
  const job = (historyWrites.get(key) || Promise.resolve()).catch(() => {}).then(() => writeHistory(cohort, record));
  historyWrites.set(key, job);
  return job.finally(() => { if (historyWrites.get(key) === job) historyWrites.delete(key); });
}

async function finishTermination({ kick, confirmMembership, rollback, pause, finalize, save }) {
  try {
    await kick();
  } catch (error) {
    const membership = await confirmMembership();
    if (membership !== 'removed') {
      if (membership === 'present') await rollback();
      await pause();
      if (membership === 'unknown') throw new Error('Discord removal could not be verified. Inactive status was retained for mentor review.');
      throw error;
    }
  }
  // After a confirmed kick, message edits and audit writes can fail without
  // sending the student through the reactivation path.
  const results = await Promise.allSettled([finalize(), save()]);
  return {
    noticesPending: results[0].status === 'rejected' || results[0].value === false,
    historyPending: results[1].status === 'rejected',
  };
}

function pendingButtons(id) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`terminate:confirm:${id}`).setLabel('Announce and remove').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`terminate:cancel:${id}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );
}

async function executeTermination(client, interaction, cohort, request) {
  const guild = interaction.guild;
  const member = await guild.members.fetch(request.discordId).catch(() => null);
  if (!member || member.user.bot || cohort.supervisorIds.includes(member.id)) throw new Error('Target is no longer an eligible student');
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.KickMembers) || !member.kickable) {
    throw new Error('Bot cannot remove this member. Put the bot role above the student roles and grant Kick Members');
  }
  const refreshed = await collectTerminationEvidence(cohort, member.id);
  const terminationChannel = await ensureStandardChannel(client, cohort, guild, 'terminated');
  const discussionId = cohort.channels?.discussion;
  const discussion = discussionId ? await guild.channels.fetch(discussionId).catch(() => null) : null;
  if (!discussion?.isTextBased?.()) throw new Error('The configured discussion channel is missing or unavailable');

  const record = {
    id: request.id,
    cohortName: cohort.name,
    guildId: cohort.guildId,
    discordId: member.id,
    studentName: refreshed.student.name || member.displayName,
    username: member.user.username,
    reason: request.reason,
    evidence: refreshed.evidence,
    mentorId: interaction.user.id,
    createdAt: new Date().toISOString(),
  };
  const initial = { embeds: [terminationEmbed(record, 'pending')], allowedMentions: { parse: [] } };
  const noticeResults = await Promise.allSettled([terminationChannel.send(initial), discussion.send(initial)]);
  const notices = noticeResults.filter(result => result.status === 'fulfilled').map(result => result.value);
  if (notices.length !== 2) {
    await Promise.all(notices.map(message => message.edit({
      embeds: [terminationEmbed(record, 'paused')], allowedMentions: { parse: [] },
    }).catch(() => {})));
    const failed = noticeResults.find(result => result.status === 'rejected');
    throw new Error(`Both public announcements could not be verified: ${String(failed?.reason?.message || failed?.reason || 'send failed').slice(0, 250)}`);
  }
  let inactivated = false;
  const pause = () => Promise.allSettled(notices.map(message => message.edit({
    embeds: [terminationEmbed(record, 'paused')], allowedMentions: { parse: [] },
  })));
  try {
    if (!refreshed.wasAlreadyInactive) {
      const status = await setStudentsInactive(cohort, [member.id], {
        client,
        source: 'termination',
        reason: request.reason,
      });
      if (!(status.deactivated || []).map(String).includes(member.id)) {
        throw new Error(status.failures?.[0]?.error || 'Sheet inactivation could not be verified');
      }
      inactivated = true;
    }
  } catch (error) {
    await pause();
    throw error;
  }
  const followup = await finishTermination({
    kick: () => member.kick(`JP ADMIN termination: ${request.reason}`.slice(0, 500)),
    confirmMembership: () => guild.members.fetch({ user: member.id, force: true }).then(
      () => 'present', error => Number(error.code) === 10007 ? 'removed' : 'unknown'),
    rollback: async () => {
      if (!inactivated) return;
      const result = await setStudentsActive(client, cohort, [member.id], { skipSync: true }).catch(() => null);
      if (!result?.activated?.length) console.error(`[moderation] ${cohort.name} could not verify rollback for ${member.id}`);
    },
    pause,
    finalize: async () => {
      const edits = await Promise.allSettled(notices.map(message => message.edit({
        embeds: [terminationEmbed(record, 'removed')], allowedMentions: { parse: [] },
      })));
      return edits.every(edit => edit.status === 'fulfilled');
    },
    save: () => saveHistory(cohort, { ...record, removedAt: new Date().toISOString() }),
  });
  return { ...record, ...followup };
}

module.exports = function registerModeration(client) {
  client.on('messageCreate', async message => {
    if (message.author.bot || !message.guildId) return;
    const command = parseTerminateCommand(message.content);
    if (!command) return;
    const cohort = cohorts.find(item => item.guildId === message.guildId);
    if (!cohort || !cohort.supervisorIds.includes(message.author.id)) return;
    if (message.channelId !== cohort.channels.supervisor) {
      await message.reply({ content: `Run termination controls in <#${cohort.channels.supervisor}>.`, allowedMentions: { parse: [] } });
      return;
    }
    if (command.action === 'help') {
      await message.reply({ content: 'Usage: `!terminate @student clear cause written by the mentor`\nThis creates a private evidence preview and requires confirmation before any announcement or removal.', allowedMentions: { parse: [] } });
      return;
    }
    if (command.action === 'history') {
      try {
        const history = await loadHistory(cohort);
        const lines = history.slice().reverse().map(item => `• **${item.studentName}** (${item.username}) · ${item.createdAt.slice(0, 10)} · ${item.reason}`);
        await message.channel.send({
          embeds: [{ title: `Termination History — ${cohort.name}`, description: (lines.join('\n') || 'No completed bot-managed terminations are recorded.').slice(0, 4096), color: 0x7f8c8d }],
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        await message.reply({ content: `❌ History could not be read: ${error.message.slice(0, 300)}`, allowedMentions: { parse: [] } });
      }
      return;
    }
    if (command.reason.length < 5) {
      await message.reply({ content: 'Give a specific cause of at least 5 characters. No action was taken.', allowedMentions: { parse: [] } });
      return;
    }
    try {
      const member = await message.guild.members.fetch(command.discordId).catch(() => null);
      if (!member || member.user.bot || cohort.supervisorIds.includes(member.id)) throw new Error('Choose a current non-bot, non-supervisor student');
      if (!member.kickable) throw new Error('Bot role is not high enough to remove this member');
      const { student, evidence } = await collectTerminationEvidence(cohort, member.id);
      const id = crypto.randomBytes(6).toString('hex');
      pending.set(id, {
        id,
        guildId: cohort.guildId,
        supervisorId: message.author.id,
        discordId: member.id,
        reason: command.reason,
        expiresAt: Date.now() + CONFIRM_TTL_MS,
      });
      await message.channel.send({
        embeds: [new EmbedBuilder()
          .setTitle(`Confirm Student Termination — ${student.name || member.displayName}`)
          .setColor(0xe67e22)
          .setDescription([
            `**Cause to publish:** ${command.reason}`,
            `**Evidence period:** ${evidence.periodStart} to ${evidence.periodEnd}`,
            '', ...evidenceLines(evidence), '',
            'Nothing has been announced or removed yet. Confirming will recheck the evidence, announce in both public channels, preserve Sheet history, then remove the member.',
          ].join('\n').slice(0, 4096)),
        ],
        components: [pendingButtons(id)],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      await message.reply({ content: `❌ Termination preview stopped safely: ${error.message.slice(0, 400)}`, allowedMentions: { parse: [] } });
    }
  });

  client.on('interactionCreate', async interaction => {
    if (!interaction.isButton() || !interaction.customId.startsWith('terminate:')) return;
    const [, action, id] = interaction.customId.split(':');
    const request = pending.get(id);
    const cohort = cohorts.find(item => item.guildId === interaction.guildId);
    if (!request || !cohort || request.guildId !== interaction.guildId || request.supervisorId !== interaction.user.id ||
        !cohort.supervisorIds.includes(interaction.user.id) || interaction.channelId !== cohort.channels.supervisor) {
      await interaction.reply({ content: 'This termination request is missing, expired, or belongs to another supervisor.', ephemeral: true }).catch(() => {});
      return;
    }
    if (request.expiresAt < Date.now()) {
      pending.delete(id);
      await interaction.update({ content: 'Termination confirmation expired. Run the command again for fresh evidence.', embeds: [], components: [] });
      return;
    }
    if (action === 'cancel') {
      pending.delete(id);
      await interaction.update({ content: 'Termination cancelled. Nothing was announced or changed.', embeds: [], components: [] });
      return;
    }
    pending.delete(id);
    await interaction.update({ content: 'Rechecking evidence and permissions…', embeds: [], components: [], allowedMentions: { parse: [] } });
    try {
      const record = await executeTermination(client, interaction, cohort, request);
      const pending = [record.noticesPending && 'announcement edits', record.historyPending && 'private audit write'].filter(Boolean);
      await interaction.editReply({ content: `✅ ${record.studentName} was announced, marked inactive, and removed from the server.${pending.length ? ` Mentor follow-up needed for ${pending.join(' and ')}. Audit ID: ${record.id}.` : ''}`, components: [], allowedMentions: { parse: [] } });
    } catch (error) {
      await interaction.editReply({ content: `❌ Termination stopped safely: ${error.message.slice(0, 400)}. If any public pending notice was created, it was changed to “paused.”`, components: [], allowedMentions: { parse: [] } });
    }
  });
};

module.exports.EVIDENCE_DAYS = EVIDENCE_DAYS;
module.exports.activeDates = activeDates;
module.exports.evidenceLines = evidenceLines;
module.exports.finishTermination = finishTermination;
module.exports.parseTerminateCommand = parseTerminateCommand;
module.exports.scheduledKeys = scheduledKeys;
module.exports.summarizeEvidence = summarizeEvidence;
