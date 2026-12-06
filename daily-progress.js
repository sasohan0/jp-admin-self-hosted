'use strict';

const { EmbedBuilder } = require('discord.js');
const { cohorts } = require('./config');
const { appsScriptGet, appsScriptPost } = require('./apps-script-api');
const { isOn } = require('./automations');
const { chunkLines } = require('./message-chunks');
const { getRoster, isExcluded } = require('./roster');
const { isScheduledToday } = require('./scheduler');
const { ensureStandardChannel } = require('./setup-command');
const { scheduleAtSetting } = require('./runtime-schedule');
const { getNumber } = require('./settings');
const { getWeeklyTargets } = require('./weekly-targets');
const { currentWorkWeek, trackedActiveDays } = require('./weekly-ranking');
const { dateKeyInZone, shiftDateKey } = require('./work-calendar');

const BAND = Object.freeze({
  gold: { min: 85, emoji: '🏆', label: 'Golden', color: 0xf1c40f },
  green: { min: 70, emoji: '🟢', label: 'Green', color: 0x2ecc71 },
  yellow: { min: 50, emoji: '🟡', label: 'Yellow', color: 0xf39c12 },
  red: { min: 0, emoji: '🔴', label: 'Needs focus', color: 0xe74c3c },
});

function progressBand(percent) {
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  if (value >= BAND.gold.min) return BAND.gold;
  if (value >= BAND.green.min) return BAND.green;
  if (value >= BAND.yellow.min) return BAND.yellow;
  return BAND.red;
}

function progressBar(percent, width = 10) {
  const value = Math.max(0, Math.min(100, Number(percent) || 0));
  const filled = Math.round(value / 100 * width);
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

function ratio(value, target) {
  const goal = Number(target) || 0;
  if (goal <= 0) return null;
  return Math.min(1, Math.max(0, (Number(value) || 0) / goal));
}

function profileChecklist(info, tracker) {
  const checks = [
    { key: 'identity', label: 'Discord identity', done: Boolean(info?.discordId && info?.username) },
    { key: 'resume', label: 'Updated resume', done: Boolean(String(info?.resume || '').trim()) },
    { key: 'tracker', label: 'Job tracker', done: Boolean(tracker?.sheetId) },
    { key: 'project', label: 'Best project', done: Boolean(info?.projects?.some(item => String(item?.link || '').trim())) },
  ];
  return { checks, done: checks.filter(item => item.done).length, total: checks.length };
}

function scoreStudent(input) {
  const profile = input.profile || { done: 0, total: 4 };
  const components = [
    ratio(profile.done, profile.total),
    ratio(input.today?.jobs, input.targets?.dailyApplications),
    ratio(input.today?.outreach, input.targets?.dailyOutreach),
    ratio(input.week?.attendance, input.targets?.attendance),
    ratio(input.week?.interviews, input.targets?.interviews),
    ratio(input.week?.communicationPractices, input.targets?.communicationPractices),
    ratio(input.week?.workshops, input.targets?.workshops),
  ].filter(value => value !== null);
  const percent = components.length
    ? Math.round(components.reduce((sum, value) => sum + value, 0) / components.length * 100)
    : 0;
  return { percent, band: progressBand(percent) };
}

const activeDayCount = trackedActiveDays;

function buildCarryover(base, expectedBefore, achieved) {
  const normal = Math.max(0, Number(base) || 0);
  const carry = Math.max(0, (Number(expectedBefore) || 0) - (Number(achieved) || 0));
  return { normal, carry, today: normal + carry };
}

function completionIcons(profile) {
  return profile.checks.map(item => `${item.done ? '✅' : '⬜'} ${item.label}`).join(' · ');
}

function dailyLine(student) {
  const band = progressBand(student.percent);
  return `${band.emoji} **${student.name} — ${student.percent}%** \`${progressBar(student.percent)}\` · Today: apps ${Number(student.today.jobs) || 0}/${student.targets.dailyApplications}, outreach ${Number(student.today.outreach) || 0}/${student.targets.dailyOutreach} · Week: attendance ${Number(student.week.attendance) || 0}/${student.targets.attendance}, interviews ${Number(student.week.interviews) || 0}/${student.targets.interviews} · Active days ${student.activeDays} · Profile ${student.profile.done}/${student.profile.total}`;
}

function goalLine(student) {
  const jobs = student.carry.jobs;
  const outreach = student.carry.outreach;
  const remaining = (key, targetKey = key) => Math.max(0, (Number(student.targets[targetKey]) || 0) - (Number(student.week[key]) || 0));
  return `**${student.name}** — Apps **${jobs.today}**${jobs.carry ? ` (${jobs.normal} daily + ${jobs.carry} carry-over)` : ''} · Outreach **${outreach.today}**${outreach.carry ? ` (${outreach.normal} daily + ${outreach.carry} carry-over)` : ''} · Weekly gaps: attendance ${remaining('attendance')}, interviews ${remaining('interviews')}, communication ${remaining('communicationPractices')}, workshops ${remaining('workshops')} · Profile ${completionIcons(student.profile)}`;
}

async function collectProgress(cohort, now = new Date()) {
  const today = dateKeyInZone(cohort.timezone, now);
  const range = currentWorkWeek(now, cohort.timezone);
  const [roster, infoData, sheetData, todayData, weekData, targets] = await Promise.all([
    getRoster(cohort, true),
    appsScriptGet(cohort, { action: 'studentinfo' }, { label: 'Progress profile read' }),
    appsScriptGet(cohort, { action: 'jobsheets' }, { label: 'Progress tracker read' }),
    appsScriptGet(cohort, { action: 'performance', start: today, end: today }, { label: 'Daily progress read' }),
    appsScriptGet(cohort, { action: 'performance', start: range.start, end: range.end }, { label: 'Weekly progress read' }),
    getWeeklyTargets(cohort, range),
  ]);
  const active = roster.filter(student => !isExcluded(cohort, student));
  const byEmail = list => new Map((list || []).map(item => [String(item.email || '').toLowerCase(), item]));
  const infos = byEmail(infoData.students);
  const trackers = byEmail(sheetData.sheets);
  const todayByEmail = byEmail(todayData.students);
  const weekByEmail = byEmail(weekData.students);
  const students = active.map(rosterStudent => {
    const email = String(rosterStudent.email || '').toLowerCase();
    const todayStats = todayByEmail.get(email) || {};
    const weekStats = weekByEmail.get(email) || {};
    const profile = profileChecklist(infos.get(email) || rosterStudent, trackers.get(email));
    const score = scoreStudent({ profile, today: todayStats, week: weekStats, targets });
    return {
      discordId: rosterStudent.discordId,
      name: rosterStudent.name || weekStats.name || 'Unknown student',
      today: todayStats,
      week: weekStats,
      targets,
      profile,
      activeDays: activeDayCount(weekStats),
      ...score,
    };
  }).sort((a, b) => b.percent - a.percent || a.name.localeCompare(b.name));
  return { today, range, targets, students };
}

async function collectMorningGoals(cohort, now = new Date()) {
  const report = await collectProgress(cohort, now);
  const priorEnd = shiftDateKey(report.today, -1);
  let priorTargets = { applications: 0, outreach: 0 };
  let priorByEmail = new Map();
  if (priorEnd >= report.range.start) {
    const [priorData, expected] = await Promise.all([
      appsScriptGet(cohort, { action: 'performance', start: report.range.start, end: priorEnd }, { label: 'Progress carry-over read' }),
      getWeeklyTargets(cohort, { start: report.range.start, end: priorEnd }),
    ]);
    priorTargets = expected;
    priorByEmail = new Map((priorData.students || []).map(item => [String(item.email || '').toLowerCase(), item]));
  }
  const byId = new Map((await getRoster(cohort)).map(item => [String(item.discordId || ''), item]));
  for (const student of report.students) {
    const email = String(byId.get(String(student.discordId))?.email || '').toLowerCase();
    const prior = priorByEmail.get(email) || {};
    student.carry = {
      jobs: buildCarryover(report.targets.dailyApplications, priorTargets.applications, prior.jobs),
      outreach: buildCarryover(report.targets.dailyOutreach, priorTargets.outreach, prior.outreach),
    };
  }
  return report;
}

function runStateKey(cohort, mode) {
  return `daily_progress_${mode}_v1_${cohort.guildId}`;
}

async function alreadyPosted(cohort, mode, date) {
  const result = await appsScriptGet(cohort, { action: 'getstate', k: runStateKey(cohort, mode) }, { label: 'Daily progress completion read' });
  return String(result.value || '') === date;
}

async function markPosted(cohort, mode, date) {
  await appsScriptPost(cohort, { action: 'setState', k: runStateKey(cohort, mode), v: date }, { idempotent: true, label: 'Daily progress completion write' });
}

async function postProgress(client, cohort, mode, options = {}) {
  const report = mode === 'goals' ? await collectMorningGoals(cohort) : await collectProgress(cohort);
  if (options.scheduled && await alreadyPosted(cohort, mode, report.today)) return { ...report, skipped: true };
  const guild = client.guilds.cache.get(cohort.guildId) || await client.guilds.fetch(cohort.guildId);
  const channel = await ensureStandardChannel(client, cohort, guild, 'dailyProgress');
  if (mode === 'goals') {
    await channel.send({
      embeds: [new EmbedBuilder()
        .setTitle(`🌅 Today’s Goals + Carry-over — ${cohort.name}`)
        .setColor(0x3498db)
        .setDescription(`**${report.today}** · Each carry-over is only the unfinished scheduled target from earlier working days this week. Weekly gaps shrink as work is recorded.\n\n🏆 85–100% · 🟢 70–84% · 🟡 50–69% · 🔴 below 50%`)
        .setFooter({ text: 'Keep today simple: clear carry-over first, then protect the weekly goal.' })],
      allowedMentions: { parse: [] },
    });
    const lines = report.students.map(goalLine);
    for (const chunk of chunkLines(lines, 1900)) await channel.send({ content: chunk, allowedMentions: { parse: [] } });
  } else {
    const counts = Object.values(BAND).map(band => `${band.emoji} ${band.label}: ${report.students.filter(student => progressBand(student.percent).label === band.label).length}`).join(' · ');
    await channel.send({
      embeds: [new EmbedBuilder()
        .setTitle(`📊 Daily Progress — ${cohort.name}`)
        .setColor(0xd4af37)
        .setDescription(`**${report.today}** · ${counts}\n\nThe percentage combines today’s applications/outreach, current weekly goals, and profile readiness. It measures recorded participation—not passive Discord reading time.`)
        .setFooter({ text: '🏆 85–100% · 🟢 70–84% · 🟡 50–69% · 🔴 below 50%' })],
      allowedMentions: { parse: [] },
    });
    const lines = report.students.map(dailyLine);
    for (const chunk of chunkLines(lines, 1900)) await channel.send({ content: chunk, allowedMentions: { parse: [] } });
  }
  if (options.scheduled) await markPosted(cohort, mode, report.today);
  return { ...report, skipped: false };
}

module.exports = function registerDailyProgress(client) {
  for (const cohort of cohorts) {
    scheduleAtSetting(cohort, 'daily-goals', 'dailygoalstime', async () => {
      await postProgress(client, cohort, 'goals', { scheduled: true });
    }, { graceMinutes: 30, durable: true, eligible: async () => (await isOn(cohort, 'progress')) && (await isScheduledToday(cohort, 'progress')) });
    scheduleAtSetting(cohort, 'daily-progress', 'dailyprogresstime', async () => {
      await postProgress(client, cohort, 'progress', { scheduled: true });
    }, { graceMinutes: 30, durable: true, eligible: async () => (await isOn(cohort, 'progress')) && (await isScheduledToday(cohort, 'progress')) });
    console.log(`[daily-progress] ${cohort.name}: 07:00 goals and 22:50 progress schedules active`);
  }

  client.on('messageCreate', async message => {
    if (message.author.bot || !message.guildId) return;
    const lower = message.content.trim().toLowerCase();
    const mode = lower === '!dailygoals' ? 'goals' : lower === '!dailyprogress' ? 'progress' : '';
    if (!mode) return;
    const cohort = cohorts.find(item => item.guildId === message.guildId);
    if (!cohort || !cohort.supervisorIds.includes(message.author.id)) return;
    if (message.channelId !== cohort.channels.supervisor) {
      await message.reply({ content: `Run this supervisor command in <#${cohort.channels.supervisor}>.`, allowedMentions: { parse: [] } });
      return;
    }
    await message.reply({ content: `Building the ${mode === 'goals' ? 'morning goals' : 'daily progress'} board from verified Sheet records…`, allowedMentions: { parse: [] } });
    try {
      const result = await postProgress(client, cohort, mode);
      await message.reply({ content: `✅ Posted for ${result.students.length} active student(s) in <#${cohort.channels.dailyProgress}>.`, allowedMentions: { parse: [] } });
    } catch (error) {
      await message.reply({ content: `❌ Progress report failed safely: ${error.message.slice(0, 400)}`, allowedMentions: { parse: [] } });
    }
  });
};

module.exports.BAND = BAND;
module.exports.activeDayCount = activeDayCount;
module.exports.buildCarryover = buildCarryover;
module.exports.dailyLine = dailyLine;
module.exports.goalLine = goalLine;
module.exports.profileChecklist = profileChecklist;
module.exports.progressBand = progressBand;
module.exports.progressBar = progressBar;
module.exports.scoreStudent = scoreStudent;
