// ============================================================
//  rtbr.js - Priority for Referral / Right-To-Be-Referred board
//  Weekly announcement (Wednesday 5:30 PM by default) + !rtbr anytime.
// ============================================================
'use strict';

const { cohorts } = require('./config');
const { appsScriptGet, appsScriptPost } = require('./apps-script-api');
const { fetchGuildMembers } = require('./discord-members');
const { report, reportError } = require('./reporter');
const { isOn } = require('./automations');
const { isScheduledToday } = require('./scheduler');
const { getNumber, resolveChannel, setSetting } = require('./settings');
const { runQuotaTask } = require('./quota-queue');
const { normalizeTime, scheduleAtSetting } = require('./runtime-schedule');
const { rankWeeklyTopStudents, referralWeek } = require('./weekly-ranking');
const { getWeeklyTargets } = require('./weekly-targets');

const RTBR_ROLE_NAME = 'Right to Be Referred';
const rtbrRuns = new Map();

function rankRtbrStudents(students, topCount = 10) {
  return [...(students || [])]
    .filter(student => student && Number.isFinite(Number(student.total)) && Number(student.total) > 0)
    .sort((a, b) => Number(b.total) - Number(a.total) ||
      String(a.discordId || a.email || '').localeCompare(String(b.discordId || b.email || '')))
    .slice(0, Math.min(25, Math.max(1, Number(topCount) || 10)));
}

function buildRtbrPayload(students, options = {}) {
  if ((students || []).some(student => student.mockInterviewComplete !== undefined || typeof student.interview === 'number')) {
    return buildWeeklyRtbrPayload(students, options);
  }
  const days = Math.max(1, Number(options.days) || 7);
  const topCount = Math.min(25, Math.max(1, Number(options.topCount) || 10));
  const jobTarget = Math.max(1, Number(options.jobTarget) || 15);
  const ranked = rankRtbrStudents(students, topCount);
  if (!ranked.length) return null;

  const medals = ['🥇', '🥈', '🥉'];
  const lines = ranked.map((student, index) =>
    `${medals[index] || `**${index + 1}.**`} **${student.name || student.email || 'Student'}** — **${Number(student.total)}** ` +
    `(❓${Math.round(Number(student.questions) || 0)} · 🎯${Number(student.interviewCount) || 0} interviews/${Number(student.interviews) || 0} pts · ` +
    `💼${Number(student.jobApplications) || 0} apps/${Number(student.jobPts) || 0} pts${student.streak ? ` · 🔥${Number(student.streak)}` : ''} · ` +
    `🎤${Number(student.workshopCount) || 0} sessions/${Number(student.workshop) || 0} pts)`);

  return {
    content: '@everyone',
    allowedMentions: { parse: ['everyone'] },
    embeds: [{
      title: `🎯 Priority for Referral — last ${days} days`,
      description:
        `This **Right-To-Be-Referred** leaderboard determines priority for mentor-special job referrals. Score = question points ❓ + interviews 🎯 (15 each) + job applications 💼 (${jobTarget}/day = full marks, bonus above) + streak 🔥 + workshop sessions 🎤 (4 each).\n\n` +
        lines.join('\n'),
      color: 0xe91e63,
      footer: { text: 'Published every Thursday by default. Activity is calculated from the cohort Sheet.' },
    }],
  };
}

function buildWeeklyRtbrPayload(students, options = {}) {
  if (!students?.length) return null;
  const penalties = code => code === 'attendance-under-2' ? 'attendance <2' :
    code === 'applications-under-25' ? 'applications <25' : code;
  const medals = ['🥇', '🥈', '🥉'];
  const lines = students.map((student, index) => {
    const movement = student.movement && student.movement !== 'NEW' ? ` · ${student.movement}` : student.repeated ? ' · repeat' : ' · NEW';
    const penalty = student.penalties?.length ? ` · −${Math.abs(student.penalty)} (${student.penalties.map(item => penalties(item.code)).join(', ')})` : '';
    const interview = student.mockInterviewComplete === false
      ? 'Interview pending' : `Interview ${student.interview}/60 (Tech ${student.technical}/10 · People ${student.interpersonal}/10 · English ${student.english}/10)`;
    return `${medals[index] || `**${index + 1}.**`} **${student.name || 'Student'}** — **${student.total}/100**${movement}\n` +
      `↳ ${interview} · Activity ${student.activity}/40${penalty}`;
  });
  return {
    content: '@everyone', allowedMentions: { parse: ['everyone'] },
    embeds: [{
      title: `🎯 Weekly Top ${students.length} · Priority for Referral`,
      description: lines.join('\n').slice(0, 4096),
      color: 0xf1c40f,
      fields: [
        { name: 'Scoring', value: 'Interview 60: technical 35, interpersonal 15, English 10. Activity 40: attendance, applications/consistency, interviews, employer tasks, outreach, questions, communication, workshops.' },
        { name: 'Minimum penalties', value: 'Attendance below 2: −10 · Applications below 25: −10. Pending interviews contribute no interview points. Those students are ranked on recorded activity until scores are added.' },
        ...(options.unassessed ? [{ name: 'Pending interview scores', value: `${options.unassessed} across the cohort. The board can be recalculated after scores are saved.` }] : []),
      ],
      footer: { text: `Week ${options.start || ''} to ${options.end || ''} · Published Wednesday 17:30 by default` },
    }],
  };
}

async function ensureRtbrRole(guild) {
  await guild.roles.fetch();
  return guild.roles.cache.find(role => role.name === RTBR_ROLE_NAME) || guild.roles.create({
    name: RTBR_ROLE_NAME,
    colors: { primaryColor: 0xe91e63 },
    hoist: false,
    mentionable: false,
    reason: 'JP ADMIN weekly RTBR qualification role',
  });
}

async function syncRtbrRole(guild, rankedStudents) {
  const role = await ensureRtbrRole(guild);
  const members = await fetchGuildMembers(guild, { force: true });
  const skipped = [];
  const desired = new Set();
  for (const student of rankedStudents) {
    const memberId = String(student.discordId || '');
    if (!/^\d{15,22}$/.test(memberId) || !members.has(memberId)) skipped.push(student.name || student.email || 'Unknown student');
    else desired.add(memberId);
  }
  const remove = role.members.filter(member => !desired.has(member.id));
  let added = 0;
  const failures = [];
  for (const memberId of desired) {
    const member = members.get(memberId);
    if (!member.roles.cache.has(role.id)) {
      try { await member.roles.add(role, 'JP ADMIN weekly RTBR qualification'); added++; }
      catch (error) { failures.push(`${member.displayName || memberId}: ${error.message}`); }
    }
  }
  for (const member of remove.values()) {
    try { await member.roles.remove(role, 'JP ADMIN weekly RTBR recalculation'); }
    catch (error) { failures.push(`${member.displayName || member.id}: ${error.message}`); }
  }
  return { roleId: role.id, added, removed: remove.size, qualified: desired.size, skipped, failures };
}

function weeklyMessageStateKey(cohort, weekStart) {
  return `rtbr_weekly_message_${cohort.guildId}_${String(weekStart || '').replace(/[^0-9-]/g, '')}`;
}

async function upsertRtbrMessage(cohort, channel, payload, weekStart) {
  const stateKey = weeklyMessageStateKey(cohort, weekStart);
  const saved = await appsScriptGet(cohort, { action: 'getstate', k: stateKey }, { label: 'RTBR message checkpoint' });
  let message = null;
  if (/^\d{15,22}$/.test(String(saved.value || ''))) {
    message = await channel.messages.fetch(String(saved.value)).catch(error => {
      if (Number(error.code) === 10008) return null;
      throw error;
    });
  }
  const marker = `RTBR week ${weekStart}`;
  payload = { ...payload, embeds: payload.embeds.length ? payload.embeds.map(embed => ({
    ...embed, footer: { text: `${embed.footer.text} · ${marker}` },
  })) : [{ title: 'Priority for Referral', footer: { text: marker } }] };
  if (!message) {
    const recent = await channel.messages.fetch({ limit: 100 });
    message = recent.find(item => item.author?.id === channel.client.user.id &&
      item.embeds.some(embed => embed.footer?.text?.endsWith(marker))) || null;
  }
  if (message) await message.edit({ ...payload, allowedMentions: { parse: [] } });
  else message = await channel.send(payload);
  if (String(saved.value || '') !== message.id) {
    await appsScriptPost(cohort, { action: 'setState', k: stateKey, v: message.id }, { idempotent: true, label: 'RTBR message checkpoint write' });
  }
  return message;
}

function postRtbr(client, cohort) {
  if (rtbrRuns.has(cohort.guildId)) return rtbrRuns.get(cohort.guildId);
  const task = publishRtbr(client, cohort).finally(() => rtbrRuns.delete(cohort.guildId));
  rtbrRuns.set(cohort.guildId, task);
  return task;
}

async function publishRtbr(client, cohort) {
  const topCount = await getNumber(cohort, 'rtbrtop');
  const range = referralWeek(new Date(), cohort.timezone);
  const targets = await getWeeklyTargets(cohort, range);
  const input = await appsScriptGet(cohort, {
    action: 'weeklytopinput', start: range.start, end: range.end, guildId: cohort.guildId,
  }, { label: 'Weekly Top 10 input', timeoutMs: 120000 });
  if (!Array.isArray(input.students)) throw new Error('Weekly ranking input could not be verified');
  const ranked = rankWeeklyTopStudents(input.students, targets, topCount);
  const channelId = await resolveChannel(cohort, 'channel_rtbr', cohort.channels.rtbr);
  const channel = await client.channels.fetch(channelId);
  const payload = buildWeeklyRtbrPayload(ranked, {
    start: range.start, end: range.end, unassessed: (input.unassessed || []).length,
  });
  if (!payload) {
    await upsertRtbrMessage(cohort, channel, {
      content: '📊 There is no verified activity or interview score to rank for this week yet.',
      allowedMentions: { parse: [] }, embeds: [], components: [],
    }, range.start);
    const roleResult = await reconcilePublishedRoles(client, cohort, []);
    report(cohort.name, 'RTBR checked: no activity in the configured window');
    return { students: 0, channelId, roleResult, sheetSaved: true, unassessed: (input.unassessed || []).length };
  }
  const saved = await appsScriptPost(cohort, {
    action: 'saveWeeklyTop10', weekStart: range.start, weekEnd: range.end, students: ranked,
  }, { idempotent: true, label: 'Weekly Top 10 snapshot' }).catch(() => null);
  if (saved?.ok !== true) reportError(cohort.name, 'RTBR Sheet snapshot could not be confirmed. The Discord ranking can still publish.');
  const metadata = new Map((saved?.students || []).map(student => [student.email, student]));
  for (const student of ranked) Object.assign(student, metadata.get(student.email) || {});
  await upsertRtbrMessage(cohort, channel, buildWeeklyRtbrPayload(ranked, {
    start: range.start, end: range.end, unassessed: (input.unassessed || []).length,
  }), range.start);
  const roleResult = await reconcilePublishedRoles(client, cohort, ranked.filter(student => student.total > 0));
  const announced = ranked.length;
  report(cohort.name, `RTBR announced (${announced} ranked students)`);
  return { students: announced, channelId, roleResult, sheetSaved: saved?.ok === true, unassessed: (input.unassessed || []).length };
}

async function reconcilePublishedRoles(client, cohort, ranked) {
  try { return await syncRtbrRole(await client.guilds.fetch(cohort.guildId), ranked); }
  catch (error) {
    reportError(cohort.name, `RTBR role reconciliation failed after publication: ${error.message}`);
    return { skipped: [], failures: ['Role reconciliation needs a retry'] };
  }
}

module.exports = function registerRtbr(client) {
  for (const cohort of cohorts) {
    scheduleAtSetting(cohort, 'rtbr', 'rtbrtime', async () => {
      try {
        const result = await runQuotaTask(`rtbr:${cohort.guildId}`, () => postRtbr(client, cohort));
        if (!result.sheetSaved || result.roleResult.failures.length) throw new Error('Board published; Sheet or role reconciliation is pending');
      } catch (error) {
        reportError(cohort.name, `RTBR failed: ${error.message}`);
        throw error;
      }
    }, {
      graceMinutes: 120, durable: true, replaySafe: true,
      eligible: async () => (await isOn(cohort, 'rtbr')) && (await isScheduledToday(cohort, 'rtbr')),
    });
    console.log(`[rtbr] ${cohort.name}: runtime-configurable Wednesday schedule active`);
  }

  client.on('messageCreate', async msg => {
    if (msg.author.bot || !/^!rtbr(?:\s|$)/i.test(msg.content.trim())) return;
    const cohort = cohorts.find(item => item.guildId === msg.guildId);
    if (!cohort || !cohort.supervisorIds.includes(msg.author.id)) return;
    if (msg.channelId !== cohort.channels.supervisor) {
      return msg.reply(`Run this command in <#${cohort.channels.supervisor}>.`);
    }
    const command = msg.content.trim().match(/^!rtbr(?:\s+(top|time)\s+(\S+))?$/i);
    if (!command) return msg.reply('Usage: `!rtbr`, `!rtbr top 10`, or `!rtbr time 17:30`.');
    if (command[1]) {
      const action = command[1].toLowerCase();
      const value = command[2];
      if (action === 'time') {
        const time = normalizeTime(value);
        if (!time) return msg.reply('RTBR time must use 24-hour `HH:MM`.');
        try { await setSetting(cohort, 'rtbrtime', time); }
        catch (error) { return msg.reply(`❌ RTBR time update failed: ${String(error.message).slice(0, 240)}`); }
        return msg.reply(`✅ Weekly RTBR time is now **${time}** (${cohort.timezone}).`);
      }
      const number = Number(value);
      const max = 25;
      if (!Number.isInteger(number) || number < 1 || number > max) {
        return msg.reply(`RTBR ${action} must be a whole number from 1 to ${max}.`);
      }
      try { await setSetting(cohort, 'rtbrtop', number); }
      catch (error) { return msg.reply(`❌ RTBR setting update failed: ${String(error.message).slice(0, 240)}`); }
      return msg.reply(`✅ RTBR qualified-role quantity is now **${number}**.`);
    }
    await msg.reply({ content: '⏳ Calculating the Priority for Referral leaderboard and reconciling the qualification role...', allowedMentions: { parse: [] } });
    try {
      const result = await runQuotaTask(`rtbr-manual:${cohort.guildId}`, () => postRtbr(client, cohort));
      return msg.channel.send({
        content: `✅ Priority for Referral posted in <#${result.channelId}> with **${result.students}** ranked student(s). ` +
          `Pending assessment: **${result.unassessed || 0}**. Role identities skipped: **${result.roleResult.skipped.length}**. Role API failures: **${result.roleResult.failures.length}**.${result.sheetSaved ? '' : ' The Sheet snapshot needs a retry.'}`,
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      reportError(cohort.name, `Manual RTBR failed: ${error.message}`);
      return msg.channel.send(`❌ Priority for Referral failed: ${String(error.message).slice(0, 300)}`);
    }
  });
};

module.exports.buildRtbrPayload = buildRtbrPayload;
module.exports.postRtbr = postRtbr;
module.exports.rankRtbrStudents = rankRtbrStudents;
module.exports.syncRtbrRole = syncRtbrRole;
module.exports.weeklyMessageStateKey = weeklyMessageStateKey;
module.exports.RTBR_ROLE_NAME = RTBR_ROLE_NAME;
