'use strict';

const crypto = require('node:crypto');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  ModalBuilder,
  OverwriteType,
  PermissionFlagsBits,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { cohorts } = require('./config');
const { appsScriptGet, appsScriptPost } = require('./apps-script-api');
const { normalizeChannelName } = require('./channel-names');
const { localMinuteUtcMs } = require('./dawn-attendance');
const { askJson } = require('./groq');
const { dateKeyInZone, shiftDateKey, validDateKey } = require('./work-calendar');
const {
  accessRoleNames,
  hasHubAccess,
  hubFromSaved,
  loadConfig: loadRegionalConfig,
} = require('./regional-hubs');

const CHANNEL_NAME = 'inter-hub-contest';
const STATE_VERSION = 1;
const MAX_CONTEST_DAYS = 30;
const MAX_ENTRIES = 150;
const QUIZ_ATTEMPT_MS = 8 * 60 * 1000;
const closeTimers = new Map();
const entryWrites = new Map();
const attemptLocks = new Set();

function contestKey(cohort) { return `inter_hub_contest_v1_${cohort.guildId}`; }
function entryIndexKey(cohort, id) { return `inter_hub_entries_v1_${cohort.guildId}_${id}`; }
function entryKey(cohort, id, userId) { return `inter_hub_entry_v1_${cohort.guildId}_${id}_${userId}`; }

function cleanText(value, max) {
  return String(value || '').replace(/\r/g, '').trim().slice(0, max);
}

function parseTypeAndTargets(value) {
  const [rawType = '', rawTargets = 'all'] = String(value || '').split('|').map(item => item.trim());
  const aliases = { quiz: 'quiz', critical: 'critical', thinking: 'critical', project: 'project', 'mini project': 'project' };
  const type = aliases[rawType.toLowerCase()] || '';
  const targets = rawTargets.toLowerCase() === 'all'
    ? ['all']
    : [...new Set(rawTargets.split(',').map(item => item.trim().toLowerCase()).filter(Boolean))];
  return type && targets.length ? { type, targets } : null;
}

function parseDeliverableCriteria(value) {
  const text = cleanText(value, 1800);
  const match = text.match(/(?:^|\n)criteria\s*:\s*/i);
  if (!match) return null;
  const deliverable = text.slice(0, match.index).replace(/\n?deliverable\s*:\s*/i, '').trim();
  const criteria = text.slice(match.index + match[0].length).trim();
  return deliverable.length >= 5 && criteria.length >= 5 ? { deliverable, criteria } : null;
}

function localSpec(value, timezone, now) {
  const text = String(value || '').trim().toLowerCase();
  const match = text.match(/^(today|tomorrow|\d{4}-\d{2}-\d{2})(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (!match) return NaN;
  let date = match[1] === 'today' ? dateKeyInZone(timezone, now) :
    match[1] === 'tomorrow' ? shiftDateKey(dateKeyInZone(timezone, now), 1) : match[1];
  if (!validDateKey(date)) return NaN;
  const hour = match[2] === undefined ? 0 : Number(match[2]);
  const minute = match[3] === undefined ? 0 : Number(match[3]);
  if (hour > 23 || minute > 59) return NaN;
  return localMinuteUtcMs(date, hour * 60 + minute, timezone);
}

function parseContestWindow(value, timezone, now = new Date()) {
  const text = String(value || '').trim();
  const relative = text.match(/^(\d{1,3})\s*(m|min|minutes?|h|hours?|d|days?)$/i);
  let startMs = now.getTime();
  let endMs;
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2].toLowerCase()[0];
    const multiplier = unit === 'd' ? 86400000 : unit === 'h' ? 3600000 : 60000;
    endMs = startMs + amount * multiplier;
  } else {
    const parts = text.split(/\s+(?:to|until|—|–)\s+/i);
    if (parts.length !== 2) return null;
    const today = dateKeyInZone(timezone, now);
    const timeOnly = value => /^\d{1,2}:\d{2}$/.test(value.trim());
    startMs = localSpec(timeOnly(parts[0]) ? `${today} ${parts[0]}` : parts[0], timezone, now);
    endMs = localSpec(timeOnly(parts[1]) ? `${today} ${parts[1]}` : parts[1], timezone, now);
    if (/^(today|tomorrow|\d{4}-\d{2}-\d{2})$/i.test(parts[1].trim())) {
      endMs = localSpec(`${parts[1].trim()} 23:59`, timezone, now);
    } else if (timeOnly(parts[1]) && endMs <= startMs) {
      endMs = localSpec(`${shiftDateKey(today, 1)} ${parts[1]}`, timezone, now);
    }
  }
  const duration = endMs - startMs;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || duration < 5 * 60000 || duration > MAX_CONTEST_DAYS * 86400000) return null;
  return { startsAt: new Date(startMs).toISOString(), endsAt: new Date(endMs).toISOString() };
}

function parseContestCommand(content) {
  const text = String(content || '').trim();
  if (!/^!contest(?:\s|$)/i.test(text)) return null;
  const body = text.replace(/^!contest\s*/i, '').trim();
  if (!body) return { action: 'panel' };
  if (/^status$/i.test(body)) return { action: 'status' };
  if (/^submissions$/i.test(body)) return { action: 'submissions' };
  const submission = body.match(/^submission\s+(?:<@!?(\d{15,22})>|(\d{15,22}))$/i);
  if (submission) return { action: 'submission', userId: submission[1] || submission[2] };
  if (/^leaderboard$/i.test(body)) return { action: 'leaderboard' };
  if (/^close\s+confirm$/i.test(body)) return { action: 'close' };
  if (/^cancel\s+confirm$/i.test(body)) return { action: 'cancel' };
  const reset = body.match(/^reset\s+(?:<@!?(\d{15,22})>|(\d{15,22}))$/i);
  if (reset) return { action: 'reset', userId: reset[1] || reset[2] };
  const score = body.match(/^score\s+(?:<@!?(\d{15,22})>|(\d{15,22}))\s+(\d{1,3})(?:\s*\|\s*([\s\S]+))?$/i);
  if (score) return { action: 'score', userId: score[1] || score[2], score: Number(score[3]), note: cleanText(score[4], 500) };
  return { action: 'help' };
}

function finalScore(entry) {
  const parse = value => value === null || value === undefined || value === '' ? null : Number(value);
  const manual = parse(entry?.manualScore);
  if (manual !== null && Number.isFinite(manual)) return Math.max(0, Math.min(100, manual));
  const automatic = parse(entry?.autoScore);
  return automatic !== null && Number.isFinite(automatic) ? Math.max(0, Math.min(100, automatic)) : null;
}

function buildLeaderboard(entries) {
  const scored = (entries || []).map(entry => ({ ...entry, score: finalScore(entry) }))
    .filter(entry => entry.score !== null).sort((a, b) => b.score - a.score || String(a.userId).localeCompare(String(b.userId)));
  const hubs = new Map();
  for (const entry of scored) {
    const list = hubs.get(entry.hubLabel) || [];
    list.push(entry.score);
    hubs.set(entry.hubLabel, list);
  }
  const hubRanking = [...hubs].map(([hub, scores]) => ({
    hub, score: Math.round(scores.sort((a, b) => b - a).slice(0, 3).reduce((sum, value) => sum + value, 0) /
      Math.min(3, scores.length)), entries: scores.length,
  })).sort((a, b) => b.score - a.score || a.hub.localeCompare(b.hub));
  return { candidates: scored, hubs: hubRanking };
}

async function loadJson(cohort, key, fallback, label) {
  const data = await appsScriptGet(cohort, { action: 'getstate', k: key }, { label });
  try { return JSON.parse(String(data.value || '')); } catch { return fallback; }
}

async function saveJson(cohort, key, value, label) {
  const raw = JSON.stringify(value);
  if (Buffer.byteLength(raw, 'utf8') > 7800) throw new Error(`${label} is too large to store safely`);
  await appsScriptPost(cohort, { action: 'setState', k: key, v: raw }, { idempotent: true, label });
}

async function loadContest(cohort) {
  const value = await loadJson(cohort, contestKey(cohort), null, 'Inter-hub contest read');
  if (value === null) return null;
  const valid = value && typeof value === 'object' && !Array.isArray(value) &&
    value.version === STATE_VERSION && value.guildId === cohort.guildId &&
    /^[a-z0-9]{6,30}$/i.test(String(value.id || '')) &&
    ['quiz', 'critical', 'project'].includes(value.type) &&
    ['open', 'closed', 'cancelled'].includes(value.status) &&
    Number.isFinite(Date.parse(value.startsAt)) && Number.isFinite(Date.parse(value.endsAt)) &&
    Date.parse(value.endsAt) > Date.parse(value.startsAt) &&
    Array.isArray(value.targetHubKeys) && value.targetHubKeys.length >= 2;
  if (!valid) throw new Error('Saved inter-hub contest state is invalid; it was not overwritten');
  return value;
}

async function saveContest(cohort, contest) {
  return saveJson(cohort, contestKey(cohort), contest, 'Inter-hub contest write');
}

async function loadEntryIds(cohort, contestId) {
  const value = await loadJson(cohort, entryIndexKey(cohort, contestId), [], 'Contest entry index read');
  return Array.isArray(value) ? [...new Set(value.map(String).filter(id => /^\d{15,22}$/.test(id)))].slice(0, MAX_ENTRIES) : [];
}

async function loadEntry(cohort, contestId, userId) {
  return loadJson(cohort, entryKey(cohort, contestId, userId), null, 'Contest entry read');
}

async function saveEntry(cohort, contestId, userId, entry) {
  const queueKey = `${cohort.guildId}:${contestId}`;
  const prior = entryWrites.get(queueKey) || Promise.resolve();
  const current = prior.catch(() => {}).then(async () => {
    await saveJson(cohort, entryKey(cohort, contestId, userId), entry, 'Contest entry write');
    const ids = await loadEntryIds(cohort, contestId);
    if (!ids.includes(String(userId))) {
      if (ids.length >= MAX_ENTRIES) throw new Error(`Contest reached its safe ${MAX_ENTRIES}-entry limit`);
      ids.push(String(userId));
      await saveJson(cohort, entryIndexKey(cohort, contestId), ids, 'Contest entry index write');
    }
    return entry;
  });
  entryWrites.set(queueKey, current);
  try { return await current; }
  finally { if (entryWrites.get(queueKey) === current) entryWrites.delete(queueKey); }
}

async function loadEntries(cohort, contestId) {
  const ids = await loadEntryIds(cohort, contestId);
  const entries = [];
  for (const batchStart of Array.from({ length: Math.ceil(ids.length / 8) }, (_, index) => index * 8)) {
    const batch = ids.slice(batchStart, batchStart + 8);
    const values = await Promise.all(batch.map(id => loadEntry(cohort, contestId, id).catch(() => null)));
    entries.push(...values.filter(Boolean));
  }
  return entries;
}

function eligibleSavedHubs(regional, targets) {
  const enabled = Object.values(regional?.hubs || {}).filter(item => item.enabled);
  if (targets?.includes('all')) return enabled;
  return enabled.filter(item => (targets || []).some(target =>
    String(item.key).toLowerCase() === target || String(item.label).toLowerCase() === target));
}

function memberHub(member, savedHubs, guild) {
  const matches = savedHubs.filter(saved => {
    const hub = hubFromSaved(saved);
    return hub && hasHubAccess(member, hub, guild);
  });
  const preferred = matches.find(saved => saved.kind === 'division') || matches[0];
  return preferred ? { key: preferred.key, label: preferred.label } : null;
}

function contestOverwrites(client, cohort, guild, regional) {
  const viewRoles = new Set(Object.values(regional.hubs || {}).filter(item => item.enabled)
    .flatMap(item => item.accessRoleIds || []));
  const readOnly = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory];
  const manage = [...readOnly, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageMessages,
    PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles];
  const rows = [{
    id: guild.roles.everyone.id, type: OverwriteType.Role,
    deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
  }];
  for (const id of viewRoles) if (guild.roles.cache.has(id)) rows.push({
    id, type: OverwriteType.Role, allow: readOnly, deny: [PermissionFlagsBits.SendMessages],
  });
  for (const id of [...new Set([...(cohort.supervisorIds || []), client.user.id])]) rows.push({
    id, type: OverwriteType.Member, allow: manage,
  });
  return rows;
}

async function resolvableContestOverwrites(client, cohort, guild, regional) {
  const result = [];
  for (const overwrite of contestOverwrites(client, cohort, guild, regional)) {
    if (overwrite.type === OverwriteType.Role || overwrite.id === client.user.id) {
      result.push(overwrite);
      continue;
    }
    if (await guild.members.fetch(overwrite.id).catch(() => null)) result.push(overwrite);
  }
  return result;
}

async function ensureContestChannel(client, cohort, guild, regional) {
  await guild.channels.fetch().catch(() => null);
  let channel = guild.channels.cache.find(item => item.type === ChannelType.GuildText &&
    normalizeChannelName(item.name) === CHANNEL_NAME);
  const parent = regional.categoryId && guild.channels.cache.get(regional.categoryId);
  const overwrites = await resolvableContestOverwrites(client, cohort, guild, regional);
  if (!channel) {
    channel = await guild.channels.create({
      name: CHANNEL_NAME, type: ChannelType.GuildText,
      ...(parent?.type === ChannelType.GuildCategory ? { parent: parent.id } : {}),
      permissionOverwrites: overwrites,
      reason: 'JP ADMIN read-only inter-hub contest arena',
    });
  } else {
    if (channel.name !== CHANNEL_NAME || (parent && channel.parentId !== parent.id)) {
      channel = await channel.edit({ name: CHANNEL_NAME, ...(parent ? { parent: parent.id } : {}), reason: 'JP ADMIN contest arena repair' });
    }
    for (const overwrite of overwrites) {
      let target = overwrite.type === OverwriteType.Role ? guild.roles.cache.get(overwrite.id) :
        overwrite.id === client.user.id ? client.user : guild.members.cache.get(overwrite.id)?.user;
      if (!target && overwrite.type === OverwriteType.Member) target = (await guild.members.fetch(overwrite.id).catch(() => null))?.user;
      if (!target) continue;
      await channel.permissionOverwrites.edit(target, {
        ViewChannel: overwrite.allow?.includes(PermissionFlagsBits.ViewChannel) ? true : false,
        ReadMessageHistory: overwrite.allow?.includes(PermissionFlagsBits.ReadMessageHistory) ? true : null,
        SendMessages: overwrite.allow?.includes(PermissionFlagsBits.SendMessages) ? true : false,
        ManageMessages: overwrite.allow?.includes(PermissionFlagsBits.ManageMessages) ? true : null,
        EmbedLinks: overwrite.allow?.includes(PermissionFlagsBits.EmbedLinks) ? true : null,
        AttachFiles: overwrite.allow?.includes(PermissionFlagsBits.AttachFiles) ? true : null,
      }, { reason: 'JP ADMIN contest arena permission repair' });
    }
  }
  return channel;
}

function contestColor(contest) {
  if (contest.status === 'closed' || contest.status === 'cancelled') return 0x95a5a6;
  if (Date.now() < Date.parse(contest.startsAt)) return 0x3498db;
  return 0xe67e22;
}

function contestCard(contest) {
  const start = Math.floor(Date.parse(contest.startsAt) / 1000);
  const end = Math.floor(Date.parse(contest.endsAt) / 1000);
  const type = contest.type === 'quiz' ? 'Individual randomized quiz' :
    contest.type === 'critical' ? 'Critical-thinking response' : 'Mini-project submission';
  return {
    embeds: [new EmbedBuilder().setTitle(`🏁 ${contest.name}`).setColor(contestColor(contest))
      .setDescription([
        `**Format:** ${type}`,
        `**Eligible hubs:** ${contest.targetLabels.join(', ')}`,
        `**Window:** <t:${start}:F> → <t:${end}:F> · ends <t:${end}:R>`,
        '', `**Rules**\n${contest.rules}`,
        '', `**Deliverable**\n${contest.deliverable}`,
        '', `**Scoring criteria**\n${contest.criteria}`,
        '', '**Integrity:** one private attempt; no edits after submission. Quiz questions are individualized and time-limited. Discord cannot detect tab switching or keyboard keys, so honesty is required.',
        '**Scoring disclosure:** submission text may be assessed by the configured AI provider against the visible criteria; the mentor can review/override every score.',
      ].join('\n').slice(0, 4096))
      .setFooter({ text: 'The arena is read-only. Submit through the private button; answers are never posted here.' })],
    components: contest.status === 'open' ? [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`ihc:start:${contest.guildId}:${contest.id}:${contest.type}`)
        .setLabel(contest.type === 'quiz' ? 'Start private quiz' : 'Submit privately')
        .setStyle(ButtonStyle.Primary),
    )] : [],
    allowedMentions: { parse: [] },
  };
}

function createContestModal(cohort) {
  const field = (id, label, style, max, placeholder) => new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setRequired(true)
      .setMaxLength(max).setPlaceholder(placeholder));
  return new ModalBuilder().setCustomId(`ihc:create:${cohort.guildId}:new`)
    .setTitle('Open an inter-hub contest')
    .addComponents(
      field('name', 'Contest name', TextInputStyle.Short, 100, 'Frontend Sprint'),
      field('typeTargets', 'Type | hubs', TextInputStyle.Short, 250, 'project | all  OR  quiz | dhaka,remote'),
      field('duration', 'Duration or date/time range', TextInputStyle.Short, 120, '3d OR 2026-09-16 09:00 to 2026-09-18 22:00'),
      field('rules', 'Rules', TextInputStyle.Paragraph, 1000, 'Original work; one submission; respectful collaboration...'),
      field('deliverableCriteria', 'Deliverable then Criteria:', TextInputStyle.Paragraph, 1800, 'Deliverable: ...\nCriteria: accuracy 40, quality 30, explanation 30'),
    );
}

function submissionModal(guildId, contestId, type) {
  const label = type === 'project' ? 'Project link and concise explanation' : 'Your answer and reasoning';
  return new ModalBuilder().setCustomId(`ihc:submit:${guildId}:${contestId}:${type}`)
    .setTitle(type === 'quiz' ? 'Submit quiz answer' : 'Submit contest entry')
    .addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder()
      .setCustomId('answer').setLabel(label).setStyle(TextInputStyle.Paragraph)
      .setRequired(true).setMinLength(5).setMaxLength(4000)));
}

function scoreModal(cohort) {
  const field = (id, label, max, placeholder) => new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(id === 'note' ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setRequired(true).setMaxLength(max).setPlaceholder(placeholder));
  return new ModalBuilder().setCustomId(`ihc:score:${cohort.guildId}:current:manual`).setTitle('Score a contest submission')
    .addComponents(field('userId', 'Student Discord ID', 22, '123456789012345678'),
      field('score', 'Final score (0-100)', 3, '85'), field('note', 'Private mentor feedback', 500, 'Why this score was awarded'));
}

function contestPanel(cohort, ephemeral = true) {
  const payload = {
    embeds: [new EmbedBuilder().setTitle(`Inter-Hub Contest Controls — ${cohort.name}`).setColor(0x9b59b6)
      .setDescription('Create one timed contest, inspect private submissions, apply a final score, or close and publish the celebration leaderboard.')],
    components: [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
      .setCustomId(`ihc:panel:${cohort.guildId}:menu:admin`).setPlaceholder('Choose a contest action').addOptions(
        { label: 'Create / open contest', value: 'create', description: 'Name, format, hubs, window, rules and criteria' },
        { label: 'Status', value: 'status', description: 'View current contest and entry counts' },
        { label: 'Review submissions', value: 'submissions', description: 'Private submission and scoring summary' },
        { label: 'Score one submission', value: 'score', description: 'Set final 0–100 score and feedback' },
        { label: 'Close + leaderboard', value: 'close', description: 'Close entries and publish hub/candidate winners' },
      ))],
    allowedMentions: { parse: [] },
  };
  if (ephemeral) payload.ephemeral = true;
  return payload;
}

function contestIsOpen(contest, now = Date.now()) {
  return contest?.status === 'open' && now >= Date.parse(contest.startsAt) && now <= Date.parse(contest.endsAt);
}

async function individualizedQuestion(contest, userId) {
  const seed = crypto.createHash('sha256').update(`${contest.id}:${userId}`).digest('hex').slice(0, 8);
  try {
    const result = await askJson([
      { role: 'system', content: 'Create one concise, answerable, employment-bootcamp quiz question and its ideal answer. It must test reasoning, not trivia; never request private data. Return JSON only: {"question":"...","idealAnswer":"..."}.' },
      { role: 'user', content: `Contest deliverable/topic: ${contest.deliverable}\nMarking criteria: ${contest.criteria}\nUnique scenario seed: ${seed}` },
    ]);
    if (cleanText(result?.question, 1000).length >= 10 && cleanText(result?.idealAnswer, 1600).length >= 10) {
      return { question: cleanText(result.question, 1000), idealAnswer: cleanText(result.idealAnswer, 1600), seed };
    }
  } catch (error) {
    console.warn('[contest] individualized quiz generation fell back safely:', error.message);
  }
  return {
    question: `Scenario ${seed}: Based on “${contest.deliverable.slice(0, 300)}”, explain your approach, the most important trade-off, and how you would verify the result.`,
    idealAnswer: `A strong answer follows the contest criteria, gives a practical approach, identifies a relevant trade-off, and describes a concrete verification method.`,
    seed,
  };
}

async function automaticScore(contest, entry) {
  const answer = cleanText(entry.answer, 4000);
  if (contest.type === 'project' && /^https?:\/\/\S+$/i.test(answer)) {
    return { score: null, feedback: 'Manual review required: a link alone cannot be verified safely by the scorer.' };
  }
  try {
    const result = await askJson([
      { role: 'system', content: 'Score this contest entry strictly against the supplied criteria. Do not infer unseen link contents. Return JSON only: {"score":0-100,"feedback":"brief evidence-based explanation"}.' },
      { role: 'user', content: `Type: ${contest.type}\nDeliverable: ${contest.deliverable}\nCriteria: ${contest.criteria}\n${entry.question ? `Question: ${entry.question}\nIdeal answer: ${entry.idealAnswer}\n` : ''}Submission:\n${answer}` },
    ]);
    const score = Number(result?.score);
    if (Number.isFinite(score) && score >= 0 && score <= 100) {
      return { score: Math.round(score), feedback: cleanText(result.feedback, 500) || 'Automatically assessed against the configured criteria.' };
    }
  } catch (error) {
    console.warn('[contest] automatic scoring unavailable:', error.message);
  }
  return { score: null, feedback: 'Automatic scoring unavailable; a supervisor must set the final score.' };
}

async function updateContestCard(guild, contest) {
  const channel = guild.channels.cache.get(contest.channelId) || await guild.channels.fetch(contest.channelId).catch(() => null);
  if (!channel?.isTextBased?.()) return null;
  const message = contest.announcementId ? await channel.messages.fetch(contest.announcementId).catch(() => null) : null;
  return message ? message.edit(contestCard(contest)) : null;
}

function candidateLabel(guild, entry) {
  const member = guild.members.cache.get(String(entry.userId));
  return cleanText(member?.displayName || entry.displayName || `Member ${String(entry.userId).slice(-6)}`, 60);
}

async function publishLeaderboard(guild, cohort, contest, force = false) {
  const entries = await loadEntries(cohort, contest.id);
  const ranking = buildLeaderboard(entries);
  const channel = guild.channels.cache.get(contest.channelId) || await guild.channels.fetch(contest.channelId).catch(() => null);
  if (!channel?.isTextBased?.()) throw new Error('Contest channel is unavailable');
  if (contest.leaderboardMessageId && !force) {
    const existing = await channel.messages.fetch(contest.leaderboardMessageId).catch(() => null);
    if (existing) return existing;
  }
  const hubLines = ranking.hubs.slice(0, 10).map((item, index) =>
    `${index === 0 ? '🏆' : `${index + 1}.`} **${item.hub}** — ${item.score}/100 (top ${Math.min(3, item.entries)} of ${item.entries} scored entr${item.entries === 1 ? 'y' : 'ies'})`);
  const candidateLines = ranking.candidates.slice(0, 15).map((entry, index) =>
    `${index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : `${index + 1}.`} **${candidateLabel(guild, entry)}** — ${entry.score}/100 · ${entry.hubLabel}`);
  const payload = { embeds: [new EmbedBuilder().setTitle(`🎉 ${contest.name} — Celebration Leaderboard`).setColor(0xf1c40f)
    .setDescription([
      '**Winning hubs**', ...(hubLines.length ? hubLines : ['No scored hub entries.']),
      '', '**Top candidates**', ...(candidateLines.length ? candidateLines : ['No final scores were available.']),
      '', `${entries.length} private submission(s) received. Unscored work remains private and is not guessed.`,
    ].join('\n').slice(0, 4096))
    .setFooter({ text: 'Hub score is the average of its top three final scores (or all when fewer than three).' })], allowedMentions: { parse: [] } };
  const existing = contest.leaderboardMessageId ? await channel.messages.fetch(contest.leaderboardMessageId).catch(() => null) : null;
  const message = existing ? await existing.edit(payload) : await channel.send(payload);
  contest.leaderboardMessageId = message.id;
  await saveContest(cohort, contest);
  return message;
}

async function closeContest(client, cohort, contest, status = 'closed') {
  if (!contest || !['open', 'scheduled'].includes(contest.status)) return contest;
  contest.status = status;
  contest.closedAt = new Date().toISOString();
  await saveContest(cohort, contest);
  const guild = client.guilds.cache.get(cohort.guildId);
  if (guild) {
    await updateContestCard(guild, contest).catch(error => console.error('[contest] card close failed:', error.message));
    if (status === 'closed') await publishLeaderboard(guild, cohort, contest).catch(error => console.error('[contest] leaderboard failed:', error.message));
  }
  const timer = closeTimers.get(cohort.guildId);
  if (timer) clearTimeout(timer);
  closeTimers.delete(cohort.guildId);
  return contest;
}

function scheduleClose(client, cohort, contest) {
  const prior = closeTimers.get(cohort.guildId);
  if (prior) clearTimeout(prior);
  if (!contest || contest.status !== 'open') return;
  const remaining = Date.parse(contest.endsAt) - Date.now();
  if (remaining <= 0) {
    closeContest(client, cohort, contest).catch(error => console.error(`[contest] ${cohort.name} overdue close failed:`, error.message));
    return;
  }
  const timer = setTimeout(async () => {
    try {
      const latest = await loadContest(cohort);
      if (latest?.status !== 'open') return;
      if (Date.parse(latest.endsAt) <= Date.now()) await closeContest(client, cohort, latest);
      else scheduleClose(client, cohort, latest);
    } catch (error) { console.error(`[contest] ${cohort.name} automatic close failed:`, error.message); }
  }, Math.min(remaining, 2147483647));
  timer.unref?.();
  closeTimers.set(cohort.guildId, timer);
}

async function restoreContests(client) {
  for (const cohort of cohorts) {
    try {
      const contest = await loadContest(cohort);
      if (contest?.status === 'open') scheduleClose(client, cohort, contest);
    } catch (error) { console.error(`[contest] ${cohort.name} recovery failed:`, error.message); }
  }
}

function statusText(contest, entries = []) {
  if (!contest) return 'No contest has been created yet.';
  const scored = entries.filter(entry => finalScore(entry) !== null).length;
  return `**${contest.name}** · ${contest.type} · ${contest.status}\nWindow: <t:${Math.floor(Date.parse(contest.startsAt) / 1000)}:F> → <t:${Math.floor(Date.parse(contest.endsAt) / 1000)}:F>\nEntries: ${entries.length} · final/automatic scores: ${scored} · pending review: ${entries.length - scored}\nArena: <#${contest.channelId}>`;
}

async function submissionSummary(guild, cohort, contest) {
  const entries = await loadEntries(cohort, contest.id);
  if (!entries.length) return 'No submissions yet.';
  return entries.slice(0, 60).map(entry => {
    const score = finalScore(entry);
    return `• ${candidateLabel(guild, entry)} (${entry.userId}) · ${entry.hubLabel} · ${score === null ? 'pending review' : `${score}/100`} · ${cleanText(entry.answer, 120).replace(/\n/g, ' ')}`;
  }).join('\n').slice(0, 3900);
}

function isSupervisorInteraction(interaction, cohort) {
  return cohort && cohort.supervisorIds.includes(interaction.user.id) && interaction.channelId === cohort.channels.supervisor;
}

async function registerSlash(client) {
  const definition = new SlashCommandBuilder().setName('contest')
    .setDescription('Open private inter-hub contest controls').setDMPermission(false).toJSON();
  for (const cohort of cohorts) {
    try {
      const guild = client.guilds.cache.get(cohort.guildId) || await client.guilds.fetch(cohort.guildId);
      const commands = await guild.commands.fetch();
      const existing = commands.find(item => item.name === definition.name);
      if (existing) await guild.commands.edit(existing.id, definition);
      else await guild.commands.create(definition);
    } catch (error) { console.error(`[contest] ${cohort.name} slash registration failed:`, error.message); }
  }
}

async function createFromModal(client, interaction, cohort) {
  const regional = await loadRegionalConfig(cohort);
  const parsed = parseTypeAndTargets(interaction.fields.getTextInputValue('typeTargets'));
  if (!parsed) throw new Error('Type/hubs must look like `quiz | all` or `project | dhaka,remote`');
  const targets = eligibleSavedHubs(regional, parsed.targets);
  if (targets.length < 2) throw new Error('An inter-hub contest requires at least two enabled eligible hubs');
  const window = parseContestWindow(interaction.fields.getTextInputValue('duration'), cohort.timezone);
  if (!window) throw new Error('Use 5m–30d or `YYYY-MM-DD HH:MM to YYYY-MM-DD HH:MM` in cohort time');
  const details = parseDeliverableCriteria(interaction.fields.getTextInputValue('deliverableCriteria'));
  if (!details) throw new Error('The final field must contain both `Deliverable:` and `Criteria:` with useful details');
  const existing = await loadContest(cohort);
  if (existing && ['open', 'scheduled'].includes(existing.status)) throw new Error(`Close or cancel “${existing.name}” before opening another contest`);
  const channel = await ensureContestChannel(client, cohort, interaction.guild, regional);
  const contest = {
    version: STATE_VERSION,
    id: `${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`,
    guildId: cohort.guildId,
    name: cleanText(interaction.fields.getTextInputValue('name'), 100),
    type: parsed.type,
    targetHubKeys: targets.map(item => item.key),
    targetLabels: targets.map(item => item.label),
    ...window,
    rules: cleanText(interaction.fields.getTextInputValue('rules'), 1000),
    ...details,
    status: 'open',
    createdBy: interaction.user.id,
    createdAt: new Date().toISOString(),
    channelId: channel.id,
    announcementId: '',
    leaderboardMessageId: '',
  };
  if (contest.name.length < 3 || contest.rules.length < 5) throw new Error('Contest name and rules are too short');
  const announcement = await channel.send(contestCard(contest));
  contest.announcementId = announcement.id;
  try { await saveContest(cohort, contest); }
  catch (error) {
    await announcement.delete().catch(() => null);
    throw error;
  }
  scheduleClose(client, cohort, contest);
  return contest;
}

async function handleAdminAction(client, interaction, cohort, action) {
  if (action === 'create') return interaction.showModal(createContestModal(cohort));
  if (action === 'score') return interaction.showModal(scoreModal(cohort));
  if (action === 'close') return interaction.update({
    content: 'Close the current contest now and publish its celebration leaderboard?',
    embeds: [], components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`ihc:closeconfirm:${cohort.guildId}:current:admin`).setLabel('Close + publish').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`ihc:closecancel:${cohort.guildId}:current:admin`).setLabel('Keep open').setStyle(ButtonStyle.Secondary),
    )], allowedMentions: { parse: [] },
  });
  await interaction.deferUpdate();
  const contest = await loadContest(cohort);
  if (!contest) return interaction.editReply({ content: 'No contest exists yet.', embeds: [], components: contestPanel(cohort).components });
  if (action === 'status') {
    const entries = await loadEntries(cohort, contest.id);
    return interaction.editReply({ content: statusText(contest, entries), embeds: [], components: contestPanel(cohort).components, allowedMentions: { parse: [] } });
  }
  if (action === 'submissions') {
    return interaction.editReply({ content: await submissionSummary(interaction.guild, cohort, contest), embeds: [], components: contestPanel(cohort).components, allowedMentions: { parse: [] } });
  }
}

async function scoreEntry(interaction, cohort, values) {
  const contest = await loadContest(cohort);
  if (!contest) throw new Error('No contest exists');
  const userId = String(values.userId || '');
  const score = Number(values.score);
  if (!/^\d{15,22}$/.test(userId) || !Number.isInteger(score) || score < 0 || score > 100) throw new Error('Use a valid Discord ID and a whole score from 0 to 100');
  const entry = await loadEntry(cohort, contest.id, userId);
  if (!entry?.submittedAt) throw new Error('No submitted entry exists for that student in the current contest');
  entry.manualScore = score;
  entry.mentorNote = cleanText(values.note, 500) || 'Manually reviewed by supervisor.';
  entry.scoredBy = interaction.user.id;
  entry.scoredAt = new Date().toISOString();
  await saveEntry(cohort, contest.id, userId, entry);
  const member = interaction.guild.members.cache.get(userId) || await interaction.guild.members.fetch(userId).catch(() => null);
  entry.feedbackDelivered = Boolean(await member?.send({
    content: `🏁 **${contest.name} result**\nFinal score: **${score}/100**\nMentor feedback: ${entry.mentorNote}`,
    allowedMentions: { parse: [] },
  }).then(() => true).catch(() => false));
  entry.feedbackSentAt = entry.feedbackDelivered ? new Date().toISOString() : '';
  await saveEntry(cohort, contest.id, userId, entry);
  if (contest.status === 'closed') await publishLeaderboard(interaction.guild, cohort, contest, true);
  return entry;
}

async function handlePrefix(client, message, cohort, command) {
  if (command.action === 'panel') return message.reply(contestPanel(cohort, false));
  if (command.action === 'help') return message.reply({
    content: 'Use `/contest` for the interactive form. Other controls: `!contest status`, `submissions`, `submission @student`, `score @student 0-100 | feedback`, `reset @student`, `close confirm`, `cancel confirm`, and `leaderboard`.',
    allowedMentions: { parse: [] },
  });
  const contest = await loadContest(cohort);
  if (!contest) throw new Error('No contest exists; use `/contest` to create one');
  if (command.action === 'status') {
    const entries = await loadEntries(cohort, contest.id);
    return message.reply({ content: statusText(contest, entries), allowedMentions: { parse: [] } });
  }
  if (command.action === 'submissions') return message.reply({ content: await submissionSummary(message.guild, cohort, contest), allowedMentions: { parse: [] } });
  if (command.action === 'submission') {
    const entry = await loadEntry(cohort, contest.id, command.userId);
    if (!entry?.submittedAt) throw new Error('No submitted entry exists for that student');
    const score = finalScore(entry);
    return message.reply({
      content: [`**${candidateLabel(message.guild, entry)} · ${entry.hubLabel}**`,
        entry.question ? `**Question**\n${entry.question}` : '',
        `**Submission**\n${cleanText(entry.answer, 3000)}`,
        `**Current score:** ${score === null ? 'pending' : `${score}/100`}`,
        entry.autoFeedback ? `**Automatic feedback:** ${entry.autoFeedback}` : '',
      ].filter(Boolean).join('\n\n').slice(0, 3900), allowedMentions: { parse: [] },
    });
  }
  if (command.action === 'score') {
    const entry = await scoreEntry({ user: message.author, guild: message.guild }, cohort, command);
    return message.reply({ content: `✅ Final score set to ${entry.manualScore}/100 for ${command.userId}. ${entry.feedbackDelivered ? 'Private feedback was delivered by DM.' : 'Their DMs were unavailable; use a private channel to share the feedback.'}`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'reset') {
    const entry = await loadEntry(cohort, contest.id, command.userId);
    if (!entry) throw new Error('No attempt exists for that student');
    entry.status = 'reset';
    entry.answer = '';
    entry.submittedAt = '';
    entry.startedAt = '';
    entry.attemptEndsAt = '';
    entry.autoScore = null;
    entry.manualScore = null;
    await saveEntry(cohort, contest.id, command.userId, entry);
    return message.reply({ content: `✅ Attempt reset for ${command.userId}; the student may start again while the contest is open.`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'close') {
    await closeContest(client, cohort, contest);
    return message.reply({ content: `✅ “${contest.name}” closed and leaderboard published.`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'cancel') {
    await closeContest(client, cohort, contest, 'cancelled');
    return message.reply({ content: `✅ “${contest.name}” cancelled without publishing winners. Existing private entries were preserved for audit.`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'leaderboard') {
    if (contest.status !== 'closed') throw new Error('Close the contest before publishing its celebration leaderboard');
    await publishLeaderboard(message.guild, cohort, contest, true);
    return message.reply({ content: '✅ Celebration leaderboard posted or refreshed.', allowedMentions: { parse: [] } });
  }
}

module.exports = function registerInterHubContests(client) {
  const initialize = async () => { await restoreContests(client); await registerSlash(client); };
  if (client.isReady?.()) initialize();
  else client.once('clientReady', initialize);

  client.on('messageCreate', async message => {
    if (message.author.bot || !message.guildId) return;
    const command = parseContestCommand(message.content);
    if (!command) return;
    const cohort = cohorts.find(item => item.guildId === message.guildId);
    if (!cohort || !cohort.supervisorIds.includes(message.author.id)) return;
    if (message.channelId !== cohort.channels.supervisor) return message.reply({ content: `Run contest controls in <#${cohort.channels.supervisor}>.`, allowedMentions: { parse: [] } });
    try { await handlePrefix(client, message, cohort, command); }
    catch (error) { await message.reply({ content: `❌ Contest action stopped safely: ${error.message.slice(0, 600)}`, allowedMentions: { parse: [] } }); }
  });

  client.on('interactionCreate', async interaction => {
    if (interaction.isChatInputCommand?.() && interaction.commandName === 'contest') {
      const cohort = cohorts.find(item => item.guildId === interaction.guildId);
      if (!isSupervisorInteraction(interaction, cohort)) return interaction.reply({ content: 'Use this as a configured supervisor in private bot-admin.', ephemeral: true }).catch(() => {});
      return interaction.reply(contestPanel(cohort)).catch(() => {});
    }
    if (!interaction.customId?.startsWith('ihc:')) return;
    const [prefix, action, guildId, contestId, type] = interaction.customId.split(':');
    if (prefix !== 'ihc' || interaction.guildId !== guildId) return;
    const cohort = cohorts.find(item => item.guildId === guildId);
    if (!cohort) return interaction.reply({ content: 'This contest belongs to an unavailable cohort.', ephemeral: true }).catch(() => {});

    if (action === 'panel' && interaction.isStringSelectMenu()) {
      if (!isSupervisorInteraction(interaction, cohort)) return interaction.reply({ content: 'This panel is private to configured supervisors.', ephemeral: true }).catch(() => {});
      try { return await handleAdminAction(client, interaction, cohort, interaction.values[0]); }
      catch (error) {
        if (interaction.deferred || interaction.replied) return interaction.editReply({ content: `❌ ${error.message.slice(0, 500)}`, embeds: [], components: [] }).catch(() => {});
        return interaction.reply({ content: `❌ ${error.message.slice(0, 500)}`, ephemeral: true }).catch(() => {});
      }
    }

    if (action === 'create' && interaction.isModalSubmit()) {
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      if (!isSupervisorInteraction(interaction, cohort)) return interaction.editReply('This action is private to configured supervisors.').catch(() => {});
      try {
        const contest = await createFromModal(client, interaction, cohort);
        return interaction.editReply(`✅ Opened “${contest.name}” in <#${contest.channelId}>. The arena is read-only; all submissions are private.`);
      } catch (error) { return interaction.editReply(`❌ Contest was not opened: ${error.message.slice(0, 600)}`).catch(() => {}); }
    }

    if (action === 'score' && interaction.isModalSubmit()) {
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      if (!isSupervisorInteraction(interaction, cohort)) return interaction.editReply('This action is private to configured supervisors.').catch(() => {});
      try {
        const entry = await scoreEntry(interaction, cohort, {
          userId: interaction.fields.getTextInputValue('userId'),
          score: interaction.fields.getTextInputValue('score'),
          note: interaction.fields.getTextInputValue('note'),
        });
        return interaction.editReply(`✅ Final score saved: ${entry.manualScore}/100. ${entry.feedbackDelivered ? 'Private feedback was delivered by DM.' : 'Their DMs were unavailable; share it privately.'}`);
      } catch (error) { return interaction.editReply(`❌ ${error.message.slice(0, 500)}`).catch(() => {}); }
    }

    if (['closeconfirm', 'closecancel'].includes(action) && interaction.isButton()) {
      if (!isSupervisorInteraction(interaction, cohort)) return interaction.reply({ content: 'This action is private to configured supervisors.', ephemeral: true }).catch(() => {});
      if (action === 'closecancel') return interaction.update(contestPanel(cohort, false));
      await interaction.deferUpdate().catch(() => {});
      try {
        const contest = await loadContest(cohort);
        if (!contest || !['open', 'scheduled'].includes(contest.status)) throw new Error('No open contest exists');
        await closeContest(client, cohort, contest);
        return interaction.editReply({ content: `✅ “${contest.name}” closed and its celebration leaderboard was published.`, embeds: [], components: contestPanel(cohort).components });
      } catch (error) { return interaction.editReply({ content: `❌ ${error.message.slice(0, 500)}`, embeds: [], components: [] }).catch(() => {}); }
    }

    if (action === 'start' && interaction.isButton()) {
      if (type !== 'quiz') return interaction.showModal(submissionModal(guildId, contestId, type)).catch(() => {});
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      const attemptLock = `${guildId}:${contestId}:${interaction.user.id}`;
      if (attemptLocks.has(attemptLock)) return interaction.editReply('Your quiz attempt is already being prepared. Please wait a moment.').catch(() => {});
      attemptLocks.add(attemptLock);
      try {
        const contest = await loadContest(cohort);
        if (!contest || contest.id !== contestId || contest.type !== 'quiz' || !contestIsOpen(contest)) throw new Error('This quiz is not currently open');
        const regional = await loadRegionalConfig(cohort);
        const hubs = eligibleSavedHubs(regional, contest.targetHubKeys);
        const hub = memberHub(interaction.member, hubs, interaction.guild);
        if (!hub) throw new Error('You do not have an eligible hub role for this contest');
        let entry = await loadEntry(cohort, contest.id, interaction.user.id);
        if (entry?.submittedAt) throw new Error('Your one permitted attempt is already submitted');
        if (!entry?.question) {
          const generated = await individualizedQuestion(contest, interaction.user.id);
          const now = Date.now();
          entry = {
            version: 1, userId: interaction.user.id, displayName: interaction.member.displayName,
            hubKey: hub.key, hubLabel: hub.label, status: 'started', startedAt: new Date(now).toISOString(),
            attemptEndsAt: new Date(Math.min(Date.parse(contest.endsAt), now + QUIZ_ATTEMPT_MS)).toISOString(),
            ...generated,
          };
          await saveEntry(cohort, contest.id, interaction.user.id, entry);
        }
        const remaining = Math.max(0, Math.ceil((Date.parse(entry.attemptEndsAt) - Date.now()) / 60000));
        return interaction.editReply({
          content: `**Your private question**\n${entry.question}\n\nYou have about **${remaining} minute(s)**. One answer only; it cannot be edited after submission.`,
          components: [new ActionRowBuilder().addComponents(new ButtonBuilder()
            .setCustomId(`ihc:answer:${guildId}:${contest.id}:quiz`).setLabel('Answer now').setStyle(ButtonStyle.Success))],
          allowedMentions: { parse: [] },
        });
      } catch (error) { return interaction.editReply(`❌ ${error.message.slice(0, 500)}`).catch(() => {}); }
      finally { attemptLocks.delete(attemptLock); }
    }

    if (action === 'answer' && interaction.isButton()) {
      return interaction.showModal(submissionModal(guildId, contestId, 'quiz')).catch(() => {});
    }

    if (action === 'submit' && interaction.isModalSubmit()) {
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      const attemptLock = `${guildId}:${contestId}:${interaction.user.id}`;
      if (attemptLocks.has(attemptLock)) return interaction.editReply('Your attempt is already being processed. Only one submission can be recorded.').catch(() => {});
      attemptLocks.add(attemptLock);
      try {
        const contest = await loadContest(cohort);
        if (!contest || contest.id !== contestId || contest.type !== type || !contestIsOpen(contest)) throw new Error('This contest is not currently accepting submissions');
        const regional = await loadRegionalConfig(cohort);
        const hubs = eligibleSavedHubs(regional, contest.targetHubKeys);
        const hub = memberHub(interaction.member, hubs, interaction.guild);
        if (!hub) throw new Error('You do not have an eligible hub role for this contest');
        const previous = await loadEntry(cohort, contest.id, interaction.user.id);
        if (previous?.submittedAt) throw new Error('Your one permitted submission is already recorded and cannot be edited');
        if (type === 'quiz' && (!previous?.question || Date.now() > Date.parse(previous.attemptEndsAt))) throw new Error('Your private quiz attempt expired; ask a supervisor if a reset is justified');
        const answer = cleanText(interaction.fields.getTextInputValue('answer'), 4000);
        if (answer.length < 5) throw new Error('Submission is too short');
        const entry = {
          ...(previous || {}), version: 1, userId: interaction.user.id,
          displayName: interaction.member.displayName, hubKey: hub.key, hubLabel: hub.label,
          answer, submittedAt: new Date().toISOString(), status: 'submitted',
        };
        entry.autoScore = null;
        entry.autoFeedback = 'Automatic scoring is pending; mentor review remains available.';
        await saveEntry(cohort, contest.id, interaction.user.id, entry);
        const scored = await automaticScore(contest, entry);
        entry.autoScore = scored.score;
        entry.autoFeedback = scored.feedback;
        await saveEntry(cohort, contest.id, interaction.user.id, entry);
        return interaction.editReply(scored.score === null
          ? '✅ Your private entry is locked and saved. Automatic scoring was not reliable, so it is waiting for mentor review.'
          : `✅ Your private entry is locked and saved. Preliminary criteria score: **${scored.score}/100**. A mentor may review the final score.`);
      } catch (error) { return interaction.editReply(`❌ ${error.message.slice(0, 600)}`).catch(() => {}); }
      finally { attemptLocks.delete(attemptLock); }
    }
  });
};

module.exports.buildLeaderboard = buildLeaderboard;
module.exports.contestIsOpen = contestIsOpen;
module.exports.finalScore = finalScore;
module.exports.parseContestCommand = parseContestCommand;
module.exports.parseContestWindow = parseContestWindow;
module.exports.parseDeliverableCriteria = parseDeliverableCriteria;
module.exports.parseTypeAndTargets = parseTypeAndTargets;
