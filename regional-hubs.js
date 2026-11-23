'use strict';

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
const { isOn, setOn } = require('./automations');
const { normalizeChannelName } = require('./channel-names');
const { fetchGuildMembers } = require('./discord-members');
const { chunkLines } = require('./message-chunks');
const {
  DIVISIONS,
  DIVISION_PREFIX,
  READINESS_ROLES,
  WORK_MODE_ROLES,
  normalizeDivision,
} = require('./role-profile');
const { scheduleAtSetting } = require('./runtime-schedule');
const { isScheduledToday } = require('./scheduler');
const { currentWorkWeek } = require('./weekly-ranking');
const { dateKeyInZone } = require('./work-calendar');
const { askJson } = require('./groq');

const STATE_VERSION = 1;
const CATEGORY_NAME = 'Regional Hubs';
const MAX_SCAN_MESSAGES = 1000;
const DEFAULT_MINIMUM_MEMBERS = 3;
const SURVEY_DURATION_MS = 48 * 60 * 60 * 1000;
const SETUP_SESSION_MS = 15 * 60 * 1000;
const HUB_DIVISIONS = Object.freeze(DIVISIONS.filter(value => !['Abroad', 'Other'].includes(value)));
const REMOTE_ACCESS_ROLES = Object.freeze([WORK_MODE_ROLES.remote, READINESS_ROLES.limited]);
const surveyWrites = new Map();
const setupSessions = new Map();
const surveyTimers = new Map();
const supportCooldowns = new Map();

const WEEKLY_ROUTINE = Object.freeze([
  { day: 'Sunday', title: 'Regional opportunities + outreach', detail: 'Share verified local/remote opportunities, choose the week’s outreach target, and pair members who need help starting.' },
  { day: 'Monday', title: 'Technical interview practice', detail: 'Run short role-based interview rounds, exchange practical feedback, and record one improvement goal.' },
  { day: 'Tuesday', title: 'Project and job collaboration', detail: 'Review portfolios or projects, improve one proof-of-work item, and help each other tailor one application.' },
  { day: 'Wednesday', title: 'English communication practice', detail: 'Practise introductions, recruiter messages, and concise interview answers in a respectful group session.' },
  { day: 'Thursday', title: 'Weekly reflection + next-week plan', detail: 'Review completed outreach, applications, job shares and blockers; agree on realistic carry-over goals.' },
]);

const AUTO_POLLS = Object.freeze([
  { question: 'What should this hub focus on next?', options: ['Job search and outreach', 'Interview practice', 'Projects and portfolio', 'Peer accountability'] },
  { question: 'What is your biggest action blocker this week?', options: ['Finding suitable jobs', 'Application quality', 'Interview confidence', 'Time and consistency'] },
  { question: 'Which group activity would help most?', options: ['Mock interview', 'English practice', 'CV/project review', 'Outreach sprint'] },
]);

function hubToken(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function resolveHub(value) {
  const token = hubToken(value);
  if (['remote', 'remote focus', 'remotefocus'].includes(token)) {
    return { key: 'remote', kind: 'remote', label: 'Remote Focus' };
  }
  const division = normalizeDivision(value);
  if (!HUB_DIVISIONS.includes(division)) return null;
  return { key: hubToken(division).replace(/\s+/g, '-'), kind: 'division', label: division };
}

function groupedRegionsHub(divisions) {
  const unique = [...new Set((divisions || []).map(normalizeDivision)
    .filter(division => HUB_DIVISIONS.includes(division)))];
  if (!unique.length) return null;
  return {
    key: 'small-regions', kind: 'group', divisions: unique,
    label: `Small Regions · ${unique.join(' + ')}`,
  };
}

function hubFromSaved(saved) {
  if (saved?.kind === 'merged' && Array.isArray(saved.roleNames) && saved.roleNames.length) {
    return {
      key: saved.key, kind: 'merged', label: saved.label,
      roleNames: [...saved.roleNames], sourceHubKeys: [...(saved.sourceHubKeys || [])],
    };
  }
  if (saved?.kind === 'group') return groupedRegionsHub(saved.divisions);
  return resolveHub(saved?.key || saved?.label);
}

function resolveConfiguredHub(config, value) {
  const token = hubToken(value);
  const saved = Object.values(config?.hubs || {}).find(item =>
    hubToken(item.key) === token || hubToken(item.label) === token);
  return hubFromSaved(saved) || resolveHub(value);
}

function parseRegionalCommand(content) {
  const match = String(content || '').trim().match(/^!regional(?:\s+([\s\S]+))?$/i);
  if (!match) return null;
  const body = String(match[1] || '').trim();
  if (!body || /^status$/i.test(body)) return { action: 'status' };
  const parts = body.split(/\s+/);
  const action = parts.shift().toLowerCase();
  if (action === 'setup') {
    const minimum = parts.length ? Number(String(parts.at(-1)).replace(/^min(?:imum)?=/i, '')) : DEFAULT_MINIMUM_MEMBERS;
    return { action, minimum };
  }
  if (['enable', 'disable', 'report', 'announce'].includes(action)) {
    return { action, hub: parts.join(' ') };
  }
  if (action === 'routine') return { action, hub: parts.join(' ') || 'all' };
  if (action === 'merge') {
    const confirmed = /^confirm$/i.test(parts.at(-1) || '');
    if (confirmed) parts.pop();
    return { action, hubs: parts.join(' ').split(',').map(value => value.trim()).filter(Boolean), confirmed };
  }
  if (action === 'poll') {
    const [target = '', question = '', ...options] = parts.join(' ').split('|').map(value => value.trim());
    return { action, hub: target, question, options };
  }
  if (action === 'challenge') {
    const [target = '', title = '', ...detail] = parts.join(' ').split('|').map(value => value.trim());
    return { action, hub: target, title, detail: detail.join(' | ') };
  }
  if (action === 'autopoll') {
    return { action, mode: String(parts.shift() || '').toLowerCase(), days: Number(parts.shift() || 7) };
  }
  if (action === 'aichallenge') {
    const mode = String(parts.shift() || '').toLowerCase();
    return { action, mode, value: parts.join(' ') };
  }
  if (action === 'survey') {
    const mode = parts.at(-1)?.toLowerCase();
    return { action, mode, hub: parts.slice(0, -1).join(' ') };
  }
  if (action === 'leaders') {
    const mode = String(parts.shift() || '').toLowerCase();
    return { action, mode, hub: parts.shift() || '', value: parts.join(' ') };
  }
  if (['target', 'rules', 'activities'].includes(action)) {
    return { action, hub: parts.shift() || '', value: parts.join(' ') };
  }
  return { action: 'help' };
}

function setupRecommendedKeys(rows, minimum = DEFAULT_MINIMUM_MEMBERS) {
  return (rows || []).filter(row => row.recommended === true || Number(row.count) >= minimum)
    .map(row => row.hub.key);
}

function classifyHubMessage(content) {
  const text = String(content || '').trim();
  if (!text || text.startsWith('!')) return '';
  const hasUrl = /https?:\/\/\S+/i.test(text);
  if (/^(?:\[job\]|job\s*:)/i.test(text) && hasUrl) return 'job';
  if (/^(?:\[outreach\]|outreach\s*:)/i.test(text)) return 'outreach';
  if (/^(?:\[meeting\]|meeting\s*:)/i.test(text)) return 'meeting';
  return text.length >= 3 ? 'discussion' : '';
}

function defaultLeaderCount(kind, memberCount) {
  if (kind === 'remote') return memberCount > 30 ? 4 : 3;
  return memberCount > 20 ? 3 : 2;
}

function rankCommitments(applications) {
  return [...(applications || [])].sort((a, b) =>
    ((Number(b.hours) || 0) + (Number(b.jobs) || 0) * 7) -
      ((Number(a.hours) || 0) + (Number(a.jobs) || 0) * 7) ||
    (Number(b.hours) || 0) - (Number(a.hours) || 0) ||
    (Number(b.jobs) || 0) - (Number(a.jobs) || 0) ||
    String(a.discordId || '').localeCompare(String(b.discordId || ''))
  );
}

function configKey(cohort) {
  return `regional_hubs_v1_${cohort.guildId}`;
}

function surveyKey(cohort, hubKey) {
  return `regional_survey_v1_${cohort.guildId}_${hubKey}`;
}

async function loadConfig(cohort) {
  const data = await appsScriptGet(cohort, { action: 'getstate', k: configKey(cohort) }, {
    label: 'Regional hub configuration read',
  });
  try {
    const parsed = JSON.parse(String(data.value || '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { version: STATE_VERSION, categoryId: '', hubs: {}, ...parsed, hubs: parsed.hubs || {} };
    }
  } catch { /* use safe empty state */ }
  return { version: STATE_VERSION, categoryId: '', hubs: {} };
}

async function saveConfig(cohort, config) {
  const value = JSON.stringify({
    version: STATE_VERSION,
    categoryId: config.categoryId || '',
    hubs: config.hubs || {},
    programs: config.programs || {},
  });
  if (Buffer.byteLength(value, 'utf8') > 8000) throw new Error('Regional configuration is too large; shorten custom rules text');
  await appsScriptPost(cohort, { action: 'setState', k: configKey(cohort), v: value }, {
    idempotent: true, label: 'Regional hub configuration write',
  });
}

async function loadApplications(cohort, hubKey) {
  const data = await appsScriptGet(cohort, { action: 'getstate', k: surveyKey(cohort, hubKey) }, {
    label: 'Regional leader survey read',
  });
  try {
    const parsed = JSON.parse(String(data.value || '[]'));
    return Array.isArray(parsed) ? parsed.slice(-60) : [];
  } catch { return []; }
}

async function saveApplication(cohort, hubKey, application) {
  const queueKey = `${cohort.guildId}:${hubKey}`;
  const previous = surveyWrites.get(queueKey) || Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    const applications = await loadApplications(cohort, hubKey);
    const filtered = applications.filter(item => String(item.discordId) !== String(application.discordId));
    filtered.push(application);
    const saved = filtered.slice(-60);
    await appsScriptPost(cohort, {
      action: 'setState', k: surveyKey(cohort, hubKey), v: JSON.stringify(saved),
    }, { idempotent: true, label: 'Regional leader survey write' });
    return saved;
  });
  surveyWrites.set(queueKey, current);
  try { return await current; }
  finally { if (surveyWrites.get(queueKey) === current) surveyWrites.delete(queueKey); }
}

function accessRoleNames(hub) {
  if (hub.kind === 'merged') return [...new Set(hub.roleNames || [])];
  if (hub.kind === 'group') return hub.divisions.map(division => `${DIVISION_PREFIX}${division}`);
  return hub.kind === 'remote' ? [...REMOTE_ACCESS_ROLES] : [`${DIVISION_PREFIX}${hub.label}`];
}

function roleNameEquals(a, b) {
  return hubToken(a) === hubToken(b);
}

function findRoles(guild, names) {
  return names.map(name => guild.roles.cache.find(role => roleNameEquals(role.name, name))).filter(Boolean);
}

async function ensureAccessRoles(guild, hub) {
  const roles = [];
  for (const name of accessRoleNames(hub)) {
    let role = guild.roles.cache.find(item => roleNameEquals(item.name, name));
    if (!role) role = await guild.roles.create({
      name, mentionable: false, hoist: false, reason: `JP ADMIN access role for ${hub.label}`,
    });
    roles.push(role);
  }
  return roles;
}

function hasHubAccess(member, hub, guild) {
  const ids = new Set(findRoles(guild, accessRoleNames(hub)).map(role => role.id));
  return [...ids].some(id => member.roles.cache.has(id));
}

function leaderRoleName(hub) {
  return (hub.kind === 'remote' ? 'Remote Focus Leader' : `Regional Leader · ${hub.label}`).slice(0, 100);
}

function channelName(hub) {
  if (hub.kind === 'merged') return `${(hub.sourceHubKeys || [hub.key]).join('-')}-hub`.slice(0, 100);
  if (hub.kind === 'group') return `${hub.divisions.map(division => hubToken(division).replace(/\s+/g, '-')).join('-')}-regions`.slice(0, 100);
  return hub.kind === 'remote' ? 'remote-focus' : `${hub.key}-division`;
}

async function ensureLeaderRole(guild, hub, saved) {
  let role = saved?.leaderRoleId ? guild.roles.cache.get(saved.leaderRoleId) : null;
  role ||= guild.roles.cache.find(item => roleNameEquals(item.name, leaderRoleName(hub)));
  if (!role) {
    role = await guild.roles.create({
      name: leaderRoleName(hub), color: 0x3498db, hoist: true, mentionable: false,
      reason: `JP ADMIN leader role for ${hub.label}`,
    });
  }
  if (!role.editable) throw new Error(`Move the bot role above “${role.name}”`);
  if (role.name !== leaderRoleName(hub)) {
    role = await role.edit({ name: leaderRoleName(hub), reason: 'JP ADMIN regional hub membership updated' });
  }
  return role;
}

async function ensureCategory(guild, config) {
  let category = config.categoryId ? guild.channels.cache.get(config.categoryId) : null;
  category ||= guild.channels.cache.find(channel =>
    channel.type === ChannelType.GuildCategory &&
    ['regional-hubs', 'divisional', 'regional'].includes(normalizeChannelName(channel.name)));
  if (!category) {
    category = await guild.channels.create({
      name: CATEGORY_NAME,
      type: ChannelType.GuildCategory,
      permissionOverwrites: [{
        id: guild.roles.everyone.id, type: OverwriteType.Role,
        deny: [PermissionFlagsBits.ViewChannel],
      }],
      reason: 'JP ADMIN opt-in regional hubs',
    });
  }
  config.categoryId = category.id;
  return category;
}

function channelOverwrites(client, cohort, guild, accessRoles, leaderRole, enabled) {
  const normal = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles];
  const overwrites = [{
    id: guild.roles.everyone.id, type: OverwriteType.Role,
    deny: [PermissionFlagsBits.ViewChannel],
  }];
  for (const role of accessRoles) overwrites.push({
    id: role.id, type: OverwriteType.Role,
    ...(enabled ? { allow: normal } : { deny: [PermissionFlagsBits.ViewChannel] }),
  });
  overwrites.push({
    id: leaderRole.id, type: OverwriteType.Role,
    ...(enabled ? { allow: [...normal, PermissionFlagsBits.ManageMessages, PermissionFlagsBits.ManageThreads] } :
      { deny: [PermissionFlagsBits.ViewChannel] }),
  });
  for (const id of [...new Set([...(cohort.supervisorIds || []), client.user.id])]) overwrites.push({
    id, type: OverwriteType.Member,
    allow: [...normal, PermissionFlagsBits.ManageMessages, PermissionFlagsBits.ManageThreads],
  });
  return overwrites;
}

async function resolvableHubOverwrites(client, cohort, guild, accessRoles, leaderRole, enabled) {
  const overwrites = channelOverwrites(client, cohort, guild, accessRoles, leaderRole, enabled);
  const resolved = [];
  for (const overwrite of overwrites) {
    if (overwrite.type === OverwriteType.Role || overwrite.id === client.user.id) {
      resolved.push(overwrite);
      continue;
    }
    const member = guild.members.cache.get(overwrite.id) ||
      await guild.members.fetch(overwrite.id).catch(() => null);
    if (member) resolved.push(overwrite);
  }
  return resolved;
}

async function repairHubPermissions(client, cohort, guild, channel, accessRoles, leaderRole, enabled) {
  for (const overwrite of channelOverwrites(client, cohort, guild, accessRoles, leaderRole, enabled)) {
    let target = overwrite.type === OverwriteType.Role
      ? guild.roles.cache.get(overwrite.id)
      : overwrite.id === client.user.id ? client.user : guild.members.cache.get(overwrite.id)?.user;
    if (!target && overwrite.type === OverwriteType.Member) {
      target = (await guild.members.fetch(overwrite.id).catch(() => null))?.user;
    }
    if (!target) continue;
    const state = permission => overwrite.allow?.includes(permission) ? true :
      overwrite.deny?.includes(permission) ? false : null;
    await channel.permissionOverwrites.edit(target, {
      ViewChannel: state(PermissionFlagsBits.ViewChannel),
      SendMessages: state(PermissionFlagsBits.SendMessages),
      ReadMessageHistory: state(PermissionFlagsBits.ReadMessageHistory),
      EmbedLinks: state(PermissionFlagsBits.EmbedLinks),
      AttachFiles: state(PermissionFlagsBits.AttachFiles),
      ManageMessages: state(PermissionFlagsBits.ManageMessages),
      ManageThreads: state(PermissionFlagsBits.ManageThreads),
    }, { reason: `JP ADMIN ${enabled ? 'enabled' : 'disabled'} regional hub access` });
  }
}

async function ensureHub(client, cohort, guild, hub, config, enabled = true) {
  await guild.channels.fetch().catch(() => null);
  const accessRoles = enabled ? await ensureAccessRoles(guild, hub) : findRoles(guild, accessRoleNames(hub));
  if (enabled && !accessRoles.length) {
    throw new Error(`No eligible access role exists. Expected: ${accessRoleNames(hub).join(' or ')}. Run role repair after intake data is ready`);
  }
  const saved = config.hubs[hub.key] || {};
  const leaderRole = await ensureLeaderRole(guild, hub, saved);
  const category = await ensureCategory(guild, config);
  let channel = saved.channelId ? guild.channels.cache.get(saved.channelId) : null;
  channel ||= guild.channels.cache.find(item => item.type === ChannelType.GuildText &&
    normalizeChannelName(item.name) === normalizeChannelName(channelName(hub)));
  if (!channel) {
    channel = await guild.channels.create({
      name: channelName(hub), type: ChannelType.GuildText, parent: category.id,
      permissionOverwrites: await resolvableHubOverwrites(client, cohort, guild, accessRoles, leaderRole, enabled),
      reason: `JP ADMIN opt-in hub for ${hub.label}`,
    });
  } else {
    if (channel.name !== channelName(hub) || channel.parentId !== category.id) {
      channel = await channel.edit({
        name: channelName(hub), parent: category.id,
        reason: 'JP ADMIN regional hub membership/category repair',
      });
    }
    const currentAccessIds = new Set(accessRoles.map(role => role.id));
    for (const priorId of saved.accessRoleIds || []) {
      if (!currentAccessIds.has(priorId) && channel.permissionOverwrites.cache.has(priorId)) {
        await channel.permissionOverwrites.delete(priorId, 'JP ADMIN removed stale managed regional access');
      }
    }
    await repairHubPermissions(client, cohort, guild, channel, accessRoles, leaderRole, enabled);
  }
  const members = await fetchGuildMembers(guild);
  const memberCount = [...members.values()].filter(member =>
    !member.user.bot && !cohort.supervisorIds.includes(member.id) && hasHubAccess(member, hub, guild)).length;
  config.hubs[hub.key] = {
    key: hub.key, kind: hub.kind, label: hub.label, enabled,
    divisions: hub.kind === 'group' ? [...hub.divisions] : [],
    roleNames: hub.kind === 'merged' ? [...hub.roleNames] : [],
    sourceHubKeys: hub.kind === 'merged' ? [...hub.sourceHubKeys] : [],
    channelId: channel.id, leaderRoleId: leaderRole.id,
    accessRoleIds: accessRoles.map(role => role.id),
    leaderCount: Number(saved.leaderCount) || defaultLeaderCount(hub.kind, memberCount),
    jobTarget: Number(saved.jobTarget) || 1,
    surveyOpen: enabled && Boolean(saved.surveyOpen),
    surveyAutoAt: enabled ? String(saved.surveyAutoAt || '') : '',
    surveyExtensions: enabled ? Number(saved.surveyExtensions) || 0 : 0,
    rules: String(saved.rules || '').slice(0, 300),
    activities: String(saved.activities || '').slice(0, 300),
    routineMessageId: String(saved.routineMessageId || ''),
  };
  await saveConfig(cohort, config);
  return { channel, leaderRole, memberCount, saved: config.hubs[hub.key] };
}

function defaultRules(hub) {
  return `Keep ${hub.label} useful and respectful: share genuine opportunities, give enough context, protect private information, avoid duplicate/spam posts, and help other members take action.`;
}

function defaultActivities(saved) {
  return `Use \`[JOB] link + role/company/deadline\` for jobs, \`[OUTREACH] short update\` for outreach, and normal messages for discussion. Members help each other; leaders coordinate discussion, job discovery and meetings. Daily job-sharing target: ${saved.jobTarget}.`;
}

function weekdayInZone(timezone, date = new Date()) {
  return new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'long' }).format(date);
}

function routineForDay(timezone, date = new Date()) {
  const day = weekdayInZone(timezone, date);
  return WEEKLY_ROUTINE.find(item => item.day === day) || null;
}

function routineEmbed(hub) {
  const lines = WEEKLY_ROUTINE.map(item => `**${item.day} — ${item.title}**\n${item.detail}`);
  return new EmbedBuilder().setTitle(`📌 ${hub.label} — Weekly 5-Day Routine`).setColor(0x5865f2)
    .setDescription(`${lines.join('\n\n')}\n\n**Leaders coordinate; every member contributes.** Keep tasks practical, inclusive, and focused on useful action.`.slice(0, 4096))
    .setFooter({ text: 'Use the buttons when the group needs a healthy activity or an anonymous peer-support check-in.' });
}

function supportComponents(cohort, hub) {
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`rhub:activity:${cohort.guildId}:${hub.key}`)
      .setLabel('Start a group activity').setEmoji('🎲').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`rhub:support:${cohort.guildId}:${hub.key}`)
      .setLabel('I would like peer support').setEmoji('💛').setStyle(ButtonStyle.Secondary),
  )];
}

async function upsertRoutine(channel, cohort, hub, saved) {
  let message = saved.routineMessageId
    ? await channel.messages.fetch(saved.routineMessageId).catch(() => null)
    : null;
  const payload = { embeds: [routineEmbed(hub)], components: supportComponents(cohort, hub), allowedMentions: { parse: [] } };
  message = message ? await message.edit(payload) : await channel.send(payload);
  let pinned = message.pinned;
  if (!pinned) {
    try { await message.pin('JP ADMIN regional weekly routine'); pinned = true; }
    catch { pinned = false; }
  }
  saved.routineMessageId = message.id;
  return { message, pinned };
}

async function postGuidance(channel, hub, saved, timezone = 'Asia/Dhaka') {
  const today = routineForDay(timezone);
  return channel.send({
    embeds: [new EmbedBuilder()
      .setTitle(`📍 ${hub.label} — Daily Plan`)
      .setColor(0x2ecc71)
      .setDescription([
        `**Rules:** ${saved.rules || defaultRules(hub)}`,
        '',
        `**Today’s activities:** ${saved.activities || defaultActivities(saved)}`,
        today ? `\n**${today.day} focus — ${today.title}:** ${today.detail}` : '',
        '',
        '**Leader accountability:** search and share useful jobs, keep discussion moving, organize useful meetings, and help members report action honestly. The weekly report counts this channel’s real posts.',
      ].join('\n').slice(0, 4096))
      .setFooter({ text: 'Quality matters more than spam. Prefix structured updates so they can be counted accurately.' })],
    allowedMentions: { parse: [] },
  });
}

function surveyComponents(cohort, hub) {
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`rhub:apply:${cohort.guildId}:${hub.key}`)
      .setLabel('Apply as regional leader').setStyle(ButtonStyle.Primary),
  )];
}

async function postLeaderSurvey(channel, cohort, hub, saved) {
  const deadline = saved.surveyAutoAt
    ? `<t:${Math.floor(new Date(saved.surveyAutoAt).getTime() / 1000)}:F>`
    : 'after the configured response period';
  return channel.send({
    embeds: [new EmbedBuilder().setTitle(`🌟 ${hub.label} Leader Commitment Survey`).setColor(0x5865f2)
      .setDescription(`Eligible members may publicly commit weekly time and a realistic daily job-sharing target. The bot ranks combined weekly commitment as **hours/week + (jobs/day × 7)** and will automatically appoint up to ${saved.leaderCount} leader(s) ${deadline}. Mentors retain final manual control. Do not exaggerate commitments.`)],
    components: surveyComponents(cohort, hub), allowedMentions: { parse: [] },
  });
}

function surveyModal(cohort, hub) {
  return new ModalBuilder().setCustomId(`rhub:submit:${cohort.guildId}:${hub.key}`)
    .setTitle(`${hub.label} leader commitment`.slice(0, 45))
    .addComponents(
      new ActionRowBuilder().addComponents(new TextInputBuilder()
        .setCustomId('hours').setLabel('Hours you promise each week (1–60)')
        .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(2)),
      new ActionRowBuilder().addComponents(new TextInputBuilder()
        .setCustomId('jobs').setLabel('Useful jobs you promise daily (1–20)')
        .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(2)),
    );
}

async function replaceLeaders(guild, cohort, saved, selectedIds) {
  const role = guild.roles.cache.get(saved.leaderRoleId);
  if (!role?.editable) throw new Error('Leader role is missing or above the bot role');
  const ids = [...new Set(selectedIds.map(String))];
  if (!ids.length || ids.length > 4) throw new Error('Choose between 1 and 4 eligible leaders');
  const members = await fetchGuildMembers(guild);
  for (const id of ids) {
    const member = members.get(id);
    if (!member || member.user.bot || cohort.supervisorIds.includes(id) || !hasHubAccess(member, saved, guild)) {
      throw new Error(`Member ${id} is not an eligible participant in this hub`);
    }
  }
  for (const member of role.members.values()) if (!ids.includes(member.id)) await member.roles.remove(role, 'Regional leader list replaced');
  for (const id of ids) if (!members.get(id).roles.cache.has(role.id)) await members.get(id).roles.add(role, 'Regional leader appointed');
  return ids.map(id => members.get(id));
}

function leaderAnnouncementLines(appointed, applications) {
  const appById = new Map((applications || []).map(item => [String(item.discordId), item]));
  return appointed.map(member => {
    const pledge = appById.get(member.id);
    return `• **${member.displayName}**${pledge ? ` — ${pledge.hours} hours/week and ${pledge.jobs} jobs/day promised` : ' — appointed manually by a mentor'}`;
  });
}

async function postLeaderAnnouncement(channel, hub, appointed, applications, vacant = 0) {
  const lines = leaderAnnouncementLines(appointed, applications);
  if (vacant) lines.push(`• ${vacant} leader slot(s) remain open for manual appointment.`);
  return channel.send({
    embeds: [{
      title: `🌟 ${hub.label} Leaders Appointed`,
      description: lines.join('\n'),
      color: 0xf1c40f,
    }],
    allowedMentions: { parse: [] },
  });
}

async function finalizeLeaderSurvey(client, cohort, hubKey) {
  const config = await loadConfig(cohort);
  const saved = config.hubs[hubKey];
  if (!saved?.enabled || !saved.surveyOpen || !saved.surveyAutoAt) return;
  if (new Date(saved.surveyAutoAt).getTime() > Date.now()) {
    scheduleSurveyFinalization(client, cohort, hubKey, saved.surveyAutoAt);
    return;
  }
  const guild = client.guilds.cache.get(cohort.guildId);
  if (!guild || guild.unavailable === true) throw new Error('guild is temporarily unavailable');
  const hub = hubFromSaved(saved);
  const channel = guild.channels.cache.get(saved.channelId) ||
    await guild.channels.fetch(saved.channelId).catch(() => null);
  if (!hub || !channel?.isTextBased?.()) throw new Error('hub channel is unavailable');
  const applications = await loadApplications(cohort, hub.key);
  const members = await fetchGuildMembers(guild);
  const selected = rankCommitments(applications).filter(item => {
    const member = members.get(String(item.discordId));
    return member && !member.user.bot && !cohort.supervisorIds.includes(member.id) &&
      hasHubAccess(member, hub, guild);
  }).slice(0, saved.leaderCount).map(item => String(item.discordId));
  if (!selected.length) {
    const extensions = Number(saved.surveyExtensions) || 0;
    if (extensions >= 2) {
      saved.surveyOpen = false;
      saved.surveyAutoAt = '';
      await saveConfig(cohort, config);
      await channel.send({
        content: `⚠️ The **${hub.label}** leader survey closed after two automatic extensions with no eligible applicants. A supervisor can reopen it or appoint leaders manually.`,
        allowedMentions: { parse: [] },
      });
      return;
    }
    saved.surveyExtensions = extensions + 1;
    saved.surveyAutoAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    await saveConfig(cohort, config);
    scheduleSurveyFinalization(client, cohort, hub.key, saved.surveyAutoAt);
    await channel.send({
      content: `⏳ No eligible leader commitments were received for **${hub.label}**. The survey remains open for 24 more hours.`,
      components: surveyComponents(cohort, hub), allowedMentions: { parse: [] },
    });
    return;
  }
  const appointed = await replaceLeaders(guild, cohort, saved, selected);
  await postLeaderAnnouncement(channel, hub, appointed, applications,
    Math.max(0, saved.leaderCount - appointed.length));
  saved.surveyOpen = false;
  saved.surveyAutoAt = '';
  await saveConfig(cohort, config);
}

function scheduleSurveyFinalization(client, cohort, hubKey, when) {
  const key = `${cohort.guildId}:${hubKey}`;
  if (surveyTimers.has(key)) clearTimeout(surveyTimers.get(key));
  const due = new Date(when).getTime();
  if (!Number.isFinite(due)) return;
  const delay = Math.max(1000, Math.min(due - Date.now(), 2_000_000_000));
  const timer = setTimeout(async () => {
    surveyTimers.delete(key);
    try { await finalizeLeaderSurvey(client, cohort, hubKey); }
    catch (error) {
      console.error(`[regional] ${cohort.name} automatic leader selection failed for ${hubKey}:`, error.message);
      scheduleSurveyFinalization(client, cohort, hubKey, Date.now() + 10 * 60 * 1000);
    }
  }, delay);
  timer.unref?.();
  surveyTimers.set(key, timer);
}

async function scanHub(channel, cohort, range) {
  const byMember = new Map();
  let before;
  let scanned = 0;
  let reachedStart = false;
  while (scanned < MAX_SCAN_MESSAGES && !reachedStart) {
    const batch = await channel.messages.fetch({ limit: Math.min(100, MAX_SCAN_MESSAGES - scanned), ...(before ? { before } : {}) });
    if (!batch.size) break;
    scanned += batch.size;
    const ordered = [...batch.values()].sort((a, b) => b.createdTimestamp - a.createdTimestamp);
    before = ordered.at(-1).id;
    for (const message of ordered) {
      const key = dateKeyInZone(cohort.timezone, message.createdAt);
      if (key < range.start) { reachedStart = true; continue; }
      if (key > range.end || message.author.bot) continue;
      const type = classifyHubMessage(message.content);
      if (!type) continue;
      const stats = byMember.get(message.author.id) || { discordId: message.author.id, messages: 0, jobs: 0, outreach: 0, meetings: 0, discussion: 0 };
      stats.messages++;
      if (type === 'job') stats.jobs++;
      else if (type === 'outreach') stats.outreach++;
      else if (type === 'meeting') stats.meetings++;
      else stats.discussion++;
      byMember.set(message.author.id, stats);
    }
    if (batch.size < 100) break;
  }
  return { byMember, scanned, truncated: scanned >= MAX_SCAN_MESSAGES && !reachedStart };
}

async function postWeeklyReport(guild, cohort, hub, saved) {
  const channel = guild.channels.cache.get(saved.channelId) || await guild.channels.fetch(saved.channelId).catch(() => null);
  if (!channel?.isTextBased?.()) throw new Error(`${hub.label} channel is unavailable`);
  const range = currentWorkWeek(new Date(), cohort.timezone);
  const { byMember, scanned, truncated } = await scanHub(channel, cohort, range);
  const members = await fetchGuildMembers(guild);
  const eligible = [...members.values()].filter(member => !member.user.bot &&
    !cohort.supervisorIds.includes(member.id) && hasHubAccess(member, hub, guild));
  const applications = await loadApplications(cohort, hub.key);
  const appById = new Map(applications.map(item => [String(item.discordId), item]));
  const leaderRole = guild.roles.cache.get(saved.leaderRoleId);
  const leaders = leaderRole ? [...leaderRole.members.values()] : [];
  const totals = [...byMember.values()].reduce((out, item) => ({
    jobs: out.jobs + item.jobs, outreach: out.outreach + item.outreach,
    discussion: out.discussion + item.discussion, meetings: out.meetings + item.meetings,
  }), { jobs: 0, outreach: 0, discussion: 0, meetings: 0 });
  const activeCount = [...byMember.values()].filter(item => item.messages > 0).length;
  const jobSharers = [...byMember.values()].filter(item => item.jobs > 0).length;
  const outreachParticipants = [...byMember.values()].filter(item => item.outreach > 0).length;
  const discussants = [...byMember.values()].filter(item => item.discussion > 0).length;
  const leaderLines = leaders.map(member => {
    const stats = byMember.get(member.id) || { jobs: 0, outreach: 0, discussion: 0, meetings: 0 };
    const promise = appById.get(member.id);
    return `• **${member.displayName}** — actual: jobs ${stats.jobs}, outreach ${stats.outreach}, discussion ${stats.discussion}, meetings ${stats.meetings}${promise ? ` · promised: ${promise.hours}h/week + ${promise.jobs} jobs/day` : ' · manually appointed'}`;
  });
  const contributors = [...byMember.values()].sort((a, b) => b.jobs - a.jobs || b.messages - a.messages)
    .slice(0, 10).map(item => `• **${members.get(item.discordId)?.displayName || 'Former member'}** — jobs ${item.jobs}, outreach ${item.outreach}, discussion ${item.discussion}`);
  await channel.send({
    embeds: [new EmbedBuilder()
      .setTitle(`📋 Weekly Regional Accountability — ${hub.label}`)
      .setColor(0x3498db)
      .setDescription([
        `**Week:** ${range.start} to ${range.end}`,
        `**Participation:** ${activeCount}/${eligible.length} posted · ${jobSharers} shared jobs · ${outreachParticipants} reported outreach · ${discussants} joined discussion`,
        `**Recorded:** ${totals.jobs} job shares · ${totals.outreach} outreach updates · ${totals.discussion} discussion posts · ${totals.meetings} meeting updates`,
        '', '**Leaders**', ...(leaderLines.length ? leaderLines : ['No leaders appointed yet.']),
        '', '**Top active contributors**', ...(contributors.length ? contributors : ['No qualifying posts yet.']),
        '', truncated ? `⚠️ Scan reached the safe ${MAX_SCAN_MESSAGES}-message limit; older in-week messages were not counted.` : `✅ ${scanned} recent message(s) checked within the bounded history scan.`,
      ].join('\n').slice(0, 4096))
      .setFooter({ text: 'Only [JOB] posts with a link count as job shares. Private data is never included.' })],
    allowedMentions: { parse: [] },
  });
  return { eligible: eligible.length, activeCount, totals, leaders: leaders.length, truncated };
}

function statusLines(config) {
  const hubs = Object.values(config.hubs || {});
  if (!hubs.length) return ['No regional hubs configured.'];
  return hubs.map(hub => `${hub.enabled ? '🟢' : '🔒'} **${hub.label}** — <#${hub.channelId}> · leaders ${hub.leaderCount} · jobs/day ${hub.jobTarget} · survey ${hub.surveyOpen ? 'open' : 'closed'}`);
}

async function hubCountRows(guild, cohort) {
  const members = await fetchGuildMembers(guild);
  const candidates = [...HUB_DIVISIONS.map(resolveHub), resolveHub('remote')];
  return candidates.map(hub => {
    const count = [...members.values()].filter(member => !member.user.bot &&
      !cohort.supervisorIds.includes(member.id) && hasHubAccess(member, hub, guild)).length;
    return { hub, count };
  });
}

async function availableHubCounts(guild, cohort) {
  return (await hubCountRows(guild, cohort)).map(row => `${row.hub.label}: ${row.count}`);
}

function buildSetupRows(allRows, config, minimum) {
  const enabled = Object.values(config.hubs || {}).filter(item => item.enabled);
  const coveredDivisions = new Set();
  for (const saved of enabled) {
    const hub = hubFromSaved(saved);
    if (hub?.kind === 'division') coveredDivisions.add(hub.label);
    if (hub?.kind === 'group') for (const division of hub.divisions) coveredDivisions.add(division);
  }
  const divisionRows = allRows.filter(row => row.hub.kind === 'division' &&
    !coveredDivisions.has(row.hub.label));
  const large = divisionRows.filter(row => row.count >= minimum)
    .map(row => ({ ...row, recommended: true }));
  const small = divisionRows.filter(row => row.count < minimum);
  const grouped = groupedRegionsHub(small.map(row => row.hub.label));
  const result = [...large];
  if (grouped) result.push({
    hub: grouped, count: small.reduce((sum, row) => sum + row.count, 0), recommended: true,
    note: `Merged automatically: ${grouped.divisions.join(', ')}`,
  });
  const remote = allRows.find(row => row.hub.kind === 'remote');
  if (remote && !config.hubs.remote?.enabled) result.push({
    ...remote, recommended: remote.count >= minimum,
  });
  return result;
}

function setupComponents(session) {
  const options = session.rows.map(row => ({
    label: `${row.hub.label} (${row.count})`.slice(0, 100),
    description: String(row.note || (row.recommended
      ? 'Recommended for creation'
      : `Below ${session.minimum} members — skipped by default`)).slice(0, 100),
    value: row.hub.key,
    default: session.selected.includes(row.hub.key),
  }));
  const select = new StringSelectMenuBuilder()
    .setCustomId(`rhub:setupselect:${session.guildId}:${session.id}`)
    .setPlaceholder('Choose hubs to create or restore')
    .setMinValues(0).setMaxValues(options.length).addOptions(options);
  return [
    new ActionRowBuilder().addComponents(select),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`rhub:setupapprove:${session.guildId}:${session.id}`)
        .setLabel('Approve selected').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`rhub:setupall:${session.guildId}:${session.id}`)
        .setLabel('Create all').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`rhub:setupcancel:${session.guildId}:${session.id}`)
        .setLabel('Cancel').setStyle(ButtonStyle.Secondary),
    ),
  ];
}

async function beginSetupWizard(message, cohort, config, minimum) {
  if (!Number.isInteger(minimum) || minimum < 1 || minimum > 20) {
    throw new Error('Setup minimum must be a whole number from 1 to 20');
  }
  const allRows = await hubCountRows(message.guild, cohort);
  const rows = buildSetupRows(allRows, config, minimum);
  if (!rows.length) {
    return message.reply({
      content: '✅ Every regional hub is already enabled. Use `!regional status` to review them.',
      allowedMentions: { parse: [] },
    });
  }
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const session = {
    id, guildId: cohort.guildId, userId: message.author.id, minimum, rows,
    selected: setupRecommendedKeys(rows, minimum), expiresAt: Date.now() + SETUP_SESSION_MS,
  };
  setupSessions.set(id, session);
  const existing = Object.values(config.hubs).filter(hub => hub.enabled).map(hub => hub.label);
  const sent = await message.reply({
    embeds: [new EmbedBuilder().setTitle(`Regional Hub Setup — ${cohort.name}`).setColor(0x3498db)
      .setDescription([
        `Divisions with **${minimum}+ eligible members** are preselected individually. Smaller divisions are preselected as one shared hub; a low-count Remote Focus is skipped unless selected or **Create all** is chosen.`,
        existing.length ? `Already enabled and unchanged: ${existing.join(', ')}` : 'No hubs are enabled yet.',
        '', 'Review the menu, then approve once. Creation, permissions, announcements, leader surveys, and automatic leader selection will run together.',
      ].join('\n'))],
    components: setupComponents(session), allowedMentions: { parse: [] },
  });
  session.messageId = sent.id;
  const expiry = setTimeout(() => setupSessions.delete(id), SETUP_SESSION_MS);
  expiry.unref?.();
  return sent;
}

async function completeSetupWizard(client, interaction, cohort, session, includeAll) {
  const selected = includeAll ? session.rows.map(row => row.hub.key) : session.selected;
  setupSessions.delete(session.id);
  await interaction.deferUpdate();
  await interaction.message.edit({
    embeds: [{ title: 'Creating regional hubs…', description: `Approved ${selected.length} hub(s). Applying roles, permissions, surveys, and schedules safely.`, color: 0xf1c40f }],
    components: [], allowedMentions: { parse: [] },
  });
  if (!selected.length) {
    return interaction.message.edit({
      embeds: [{ title: 'Regional setup complete', description: 'No new hubs were selected. Existing hubs were unchanged.', color: 0x95a5a6 }],
      components: [], allowedMentions: { parse: [] },
    });
  }
  const config = await loadConfig(cohort);
  const created = [];
  const failures = [];
  for (const hubKey of selected) {
    const hub = session.rows.find(row => row.hub.key === hubKey)?.hub || resolveConfiguredHub(config, hubKey);
    if (!hub) continue;
    try {
      const result = await ensureHub(client, cohort, interaction.guild, hub, config, true);
      result.saved.surveyOpen = true;
      result.saved.surveyAutoAt = new Date(Date.now() + SURVEY_DURATION_MS).toISOString();
      result.saved.surveyExtensions = 0;
      await saveConfig(cohort, config);
      scheduleSurveyFinalization(client, cohort, hub.key, result.saved.surveyAutoAt);
      created.push(`${hub.label} (${result.memberCount})`);
      try { await postGuidance(result.channel, hub, result.saved, cohort.timezone); }
      catch (error) { failures.push(`${hub.label} guidance: ${error.message}`); }
      try { await postLeaderSurvey(result.channel, cohort, hub, result.saved); }
      catch (error) { failures.push(`${hub.label} survey post: ${error.message}`); }
    } catch (error) {
      failures.push(`${hub.label}: ${error.message}`);
    }
  }
  if (created.length) {
    try {
      await setOn(cohort, 'regional', true);
      await setOn(cohort, 'regionalreport', true);
    } catch (error) {
      failures.push(`scheduled automation: ${error.message}`);
    }
  }
  const description = [
    created.length ? `✅ Enabled: ${created.join(', ')}` : 'No hubs were enabled.',
    created.length ? 'Leader surveys are open for 48 hours; eligible top commitments will be appointed and announced automatically.' : '',
    failures.length ? `⚠️ Failed safely: ${failures.join('; ')}` : '',
  ].filter(Boolean).join('\n').slice(0, 4096);
  return interaction.message.edit({
    embeds: [{ title: 'Regional setup complete', description, color: failures.length ? 0xf1c40f : 0x2ecc71 }],
    components: [], allowedMentions: { parse: [] },
  });
}

function enabledTargets(config, target) {
  const enabled = Object.values(config.hubs || {}).filter(item => item.enabled);
  if (hubToken(target) === 'all') return enabled;
  const hub = resolveConfiguredHub(config, target);
  const saved = hub && config.hubs[hub.key];
  return saved?.enabled ? [saved] : [];
}

function parsePollOptions(value) {
  const options = Array.isArray(value) ? value : String(value || '').split(/\r?\n|,/);
  return [...new Set(options.map(item => String(item).trim()).filter(Boolean))].slice(0, 10);
}

async function postPoll(channel, question, options) {
  const cleanQuestion = String(question || '').trim().slice(0, 300);
  const cleanOptions = parsePollOptions(options);
  if (cleanQuestion.length < 5 || cleanOptions.length < 2) throw new Error('A poll needs a question and at least two choices');
  return channel.send({
    poll: {
      question: { text: cleanQuestion },
      answers: cleanOptions.map(text => ({ text: text.slice(0, 55) })),
      duration: 24,
      allowMultiselect: false,
    },
    allowedMentions: { parse: [] },
  });
}

async function postChallenge(channel, hub, title, detail, source = '') {
  const cleanTitle = String(title || '').trim();
  const cleanDetail = String(detail || '').trim();
  if (cleanTitle.length < 3 || cleanDetail.length < 10) throw new Error('Challenge title and instructions are required');
  return channel.send({ embeds: [new EmbedBuilder()
    .setTitle(`🏆 ${cleanTitle}`.slice(0, 256)).setColor(0xf1c40f)
    .setDescription(`${cleanDetail}\n\n**Hub:** ${hub.label}\n**How to participate:** share progress in this channel; leaders coordinate teams and a fair recap.${source ? `\n**Resource:** ${source}` : ''}`.slice(0, 4096))
    .setFooter({ text: 'Friendly competition: reward useful progress, teamwork and honesty—not spam.' })], allowedMentions: { parse: [] } });
}

function mergedHub(config, values) {
  const source = [...new Set((values || []).map(value => {
    const hub = resolveConfiguredHub(config, value);
    return hub && config.hubs[hub.key]?.enabled ? hub.key : '';
  }).filter(Boolean))];
  if (source.length < 2) throw new Error('Choose at least two enabled hubs separated by commas');
  const saved = source.map(key => config.hubs[key]);
  const labels = saved.map(item => item.label);
  const roleNames = [...new Set(saved.flatMap(item => accessRoleNames(hubFromSaved(item))))];
  const keyBase = source.map(key => key.replace(/^merged-/, '')).join('-');
  let hash = 0;
  for (const char of keyBase) hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  return {
    key: `merged-${Math.abs(hash).toString(36)}`,
    kind: 'merged', label: labels.join(' + ').slice(0, 100),
    roleNames, sourceHubKeys: source,
  };
}

async function mergeHubs(client, guild, cohort, config, values) {
  const hub = mergedHub(config, values);
  const sources = hub.sourceHubKeys.map(key => config.hubs[key]);
  const result = await ensureHub(client, cohort, guild, hub, config, true);
  const routine = await upsertRoutine(result.channel, cohort, hub, result.saved);
  result.saved.surveyOpen = true;
  result.saved.surveyAutoAt = new Date(Date.now() + SURVEY_DURATION_MS).toISOString();
  result.saved.surveyExtensions = 0;
  await saveConfig(cohort, config);
  await postLeaderSurvey(result.channel, cohort, hub, result.saved);
  scheduleSurveyFinalization(client, cohort, hub.key, result.saved.surveyAutoAt);
  for (const source of sources) {
    const oldHub = hubFromSaved(source);
    const oldChannel = guild.channels.cache.get(source.channelId);
    if (oldChannel?.isTextBased?.()) await oldChannel.send({
      content: `🔀 This hub is preserved as read-only history. Continue in <#${result.channel.id}>.`,
      allowedMentions: { parse: [] },
    }).catch(() => null);
    if (oldHub) await ensureHub(client, cohort, guild, oldHub, config, false);
  }
  await saveConfig(cohort, config);
  return { hub, result, routine };
}

function controlPanel(cohort) {
  return {
    embeds: [new EmbedBuilder().setTitle(`Regional Hub Controls — ${cohort.name}`).setColor(0x3498db)
      .setDescription('Choose one action. All changes remain limited to this cohort. Existing hub history is preserved when hubs are merged.')],
    components: [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
      .setCustomId(`rhub:panel:${cohort.guildId}:menu`).setPlaceholder('Choose a regional action').addOptions(
        { label: 'View status', value: 'status', description: 'Show enabled hubs and settings' },
        { label: 'Post / refresh routine', value: 'routine', description: 'Pin the five-day routine in selected hubs' },
        { label: 'Create a poll', value: 'poll', description: 'Send an interactive vote to selected hubs' },
        { label: 'Send a challenge', value: 'challenge', description: 'Start a competition, game, or team challenge' },
        { label: 'Merge hubs', value: 'merge', description: 'Combine access while preserving old channel history' },
      ))],
    ephemeral: true, allowedMentions: { parse: [] },
  };
}

function adminModal(action, cohort) {
  const modal = new ModalBuilder().setCustomId(`rhub:admin${action}:${cohort.guildId}:menu`);
  const input = (id, label, style = TextInputStyle.Short, max = 300) => new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setRequired(true).setMaxLength(max));
  if (action === 'routine') return modal.setTitle('Post weekly hub routine').addComponents(input('targets', 'Hub keys (all or comma-separated)', TextInputStyle.Short, 200));
  if (action === 'poll') return modal.setTitle('Create regional poll').addComponents(
    input('targets', 'Hub keys (all or comma-separated)', TextInputStyle.Short, 200),
    input('question', 'Poll question', TextInputStyle.Short, 300),
    input('options', 'Choices (one per line, at least 2)', TextInputStyle.Paragraph, 900));
  if (action === 'challenge') return modal.setTitle('Send hub challenge').addComponents(
    input('targets', 'Hub keys (all or comma-separated)', TextInputStyle.Short, 200),
    input('title', 'Challenge title', TextInputStyle.Short, 200),
    input('detail', 'Instructions, deadline, and scoring', TextInputStyle.Paragraph, 1500));
  return modal.setTitle('Merge regional hubs').addComponents(
    input('targets', 'Enabled hub keys, comma-separated', TextInputStyle.Short, 300));
}

async function handleCommand(client, message, cohort, command) {
  const guild = message.guild;
  const config = await loadConfig(cohort);
  if (command.action === 'setup') return beginSetupWizard(message, cohort, config, command.minimum);
  if (command.action === 'status') {
    const counts = await availableHubCounts(guild, cohort);
    return message.channel.send({ embeds: [{
      title: `Regional Hubs — ${cohort.name}`,
      description: `${statusLines(config).join('\n')}\n\n**Eligible member counts (for choosing hubs)**\n${counts.join(' · ')}`,
      color: 0x3498db,
    }], allowedMentions: { parse: [] } });
  }
  if (command.action === 'help') {
    return message.reply({ content: 'Use `/regional` for the interactive control panel or `!regional setup [minimum]`. Advanced controls include `routine`, `poll`, `challenge`, `merge`, `autopoll`, `aichallenge`, enable/disable, surveys, leaders, targets, guidance and reports.', allowedMentions: { parse: [] } });
  }
  if (['report', 'announce'].includes(command.action) && hubToken(command.hub) === 'all') {
    const enabled = Object.values(config.hubs).filter(item => item.enabled);
    const failures = [];
    let posted = 0;
    for (const saved of enabled) {
      const hub = hubFromSaved(saved);
      const channel = guild.channels.cache.get(saved.channelId);
      if (!hub || !channel?.isTextBased?.()) continue;
      try {
        if (command.action === 'report') await postWeeklyReport(guild, cohort, hub, saved);
        else await postGuidance(channel, hub, saved, cohort.timezone);
        posted += 1;
      } catch (error) {
        failures.push(`${hub.label}: ${error.message}`);
      }
    }
    const details = failures.length ? `\n⚠️ ${failures.join('; ').slice(0, 1400)}` : '';
    return message.reply({ content: `✅ ${command.action} posted for ${posted}/${enabled.length} enabled hub(s).${details}`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'routine') {
    const targets = enabledTargets(config, command.hub);
    if (!targets.length) throw new Error('No enabled hub matched. Use `all` or an enabled hub key');
    const failures = [];
    let posted = 0;
    for (const saved of targets) {
      const hub = hubFromSaved(saved);
      const channel = guild.channels.cache.get(saved.channelId);
      if (!hub || !channel?.isTextBased?.()) continue;
      try {
        const result = await upsertRoutine(channel, cohort, hub, saved);
        posted += 1;
        if (!result.pinned) failures.push(`${hub.label}: posted but could not pin (check Manage Messages)`);
      } catch (error) { failures.push(`${hub.label}: ${error.message}`); }
    }
    await saveConfig(cohort, config);
    return message.reply({ content: `✅ Weekly routine refreshed for ${posted}/${targets.length} hub(s).${failures.length ? `\n⚠️ ${failures.join('; ').slice(0, 1200)}` : ''}`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'poll') {
    const targets = enabledTargets(config, command.hub);
    if (!targets.length) throw new Error('Use an enabled hub key or `all` before the first `|`');
    const options = parsePollOptions(command.options);
    if (command.question.length < 5 || options.length < 2) throw new Error('Use `!regional poll <hub|all> | question | option 1 | option 2`');
    let posted = 0;
    for (const saved of targets) {
      const channel = guild.channels.cache.get(saved.channelId);
      if (channel?.isTextBased?.()) { await postPoll(channel, command.question, options); posted += 1; }
    }
    return message.reply({ content: `✅ Poll posted in ${posted}/${targets.length} hub(s).`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'challenge') {
    const targets = enabledTargets(config, command.hub);
    if (!targets.length) throw new Error('Use an enabled hub key or `all` before the first `|`');
    let posted = 0;
    for (const saved of targets) {
      const hub = hubFromSaved(saved);
      const channel = guild.channels.cache.get(saved.channelId);
      if (hub && channel?.isTextBased?.()) { await postChallenge(channel, hub, command.title, command.detail); posted += 1; }
    }
    return message.reply({ content: `✅ Challenge posted in ${posted}/${targets.length} hub(s).`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'merge') {
    if (!command.confirmed) throw new Error('Review the hub keys, then add `confirm`: `!regional merge dhaka,sylhet confirm`. Old channels remain as locked history');
    const merged = await mergeHubs(client, guild, cohort, config, command.hubs);
    return message.reply({ content: `✅ Merged into <#${merged.result.channel.id}>. Source channels were preserved as read-only history.${merged.routine.pinned ? '' : ' The routine was posted but could not be pinned; check Manage Messages.'}`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'autopoll') {
    if (!['on', 'off'].includes(command.mode)) throw new Error('Use `!regional autopoll on [days]` or `off`');
    if (command.mode === 'on' && (!Number.isInteger(command.days) || command.days < 1 || command.days > 14)) throw new Error('Poll interval must be 1–14 days');
    config.programs ||= {};
    config.programs.autoPoll = { ...(config.programs.autoPoll || {}), enabled: command.mode === 'on', days: command.days || 7 };
    await saveConfig(cohort, config);
    return message.reply({ content: `✅ Automated hub polls are ${command.mode === 'on' ? `on every ${command.days} day(s)` : 'off'}.`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'aichallenge') {
    config.programs ||= {};
    const program = config.programs.aiChallenge ||= { enabled: false, days: 7, source: '' };
    if (command.mode === 'source') {
      if (command.value.length < 10 || command.value.length > 1000) throw new Error('Provide a 10–1000 character course/resource description');
      program.source = command.value;
    } else if (['on', 'off'].includes(command.mode)) {
      const days = Number(command.value || 7);
      if (command.mode === 'on' && (!Number.isInteger(days) || days < 1 || days > 14)) throw new Error('Challenge interval must be 1–14 days');
      program.enabled = command.mode === 'on';
      if (command.mode === 'on') program.days = days;
    } else throw new Error('Use `!regional aichallenge source <course/resource>` or `on [days]` or `off`');
    await saveConfig(cohort, config);
    return message.reply({ content: `✅ AI challenge program updated: ${program.enabled ? `on every ${program.days} day(s)` : 'off'}; source ${program.source ? 'saved' : 'not set'}.`, allowedMentions: { parse: [] } });
  }
  const hub = resolveConfiguredHub(config, command.hub);
  if (!hub) throw new Error(`Choose a Bangladesh division (${HUB_DIVISIONS.join(', ')}) or remote`);
  let saved = config.hubs[hub.key];
  if (command.action === 'enable') {
    const result = await ensureHub(client, cohort, guild, hub, config, true);
    result.saved.surveyOpen = true;
    result.saved.surveyAutoAt = new Date(Date.now() + SURVEY_DURATION_MS).toISOString();
    result.saved.surveyExtensions = 0;
    await saveConfig(cohort, config);
    await setOn(cohort, 'regional', true);
    await setOn(cohort, 'regionalreport', true);
    await postGuidance(result.channel, hub, result.saved, cohort.timezone);
    await postLeaderSurvey(result.channel, cohort, hub, result.saved);
    scheduleSurveyFinalization(client, cohort, hub.key, result.saved.surveyAutoAt);
    return message.reply({ content: `✅ <#${result.channel.id}> enabled for ${result.memberCount} eligible member(s); its 48-hour leader survey and automatic appointments are scheduled. Existing channels/data were not deleted.`, allowedMentions: { parse: [] } });
  }
  if (!saved) throw new Error(`Enable ${hub.label} first with \`!regional enable ${hub.key}\``);
  if (command.action === 'disable') {
    const result = await ensureHub(client, cohort, guild, hub, config, false);
    return message.reply({ content: `🔒 <#${result.channel.id}> disabled without deleting its messages, roles, survey, or history.`, allowedMentions: { parse: [] } });
  }
  const channel = guild.channels.cache.get(saved.channelId) || await guild.channels.fetch(saved.channelId).catch(() => null);
  if (!channel?.isTextBased?.()) throw new Error('Saved hub channel is unavailable; run the enable command to repair it');
  if (command.action === 'survey') {
    if (!['open', 'close'].includes(command.mode)) throw new Error('Use `!regional survey <hub> open|close`');
    saved.surveyOpen = command.mode === 'open';
    saved.surveyAutoAt = saved.surveyOpen ? new Date(Date.now() + SURVEY_DURATION_MS).toISOString() : '';
    saved.surveyExtensions = 0;
    await saveConfig(cohort, config);
    if (saved.surveyOpen) {
      await postLeaderSurvey(channel, cohort, hub, saved);
      scheduleSurveyFinalization(client, cohort, hub.key, saved.surveyAutoAt);
    } else if (surveyTimers.has(`${cohort.guildId}:${hub.key}`)) {
      clearTimeout(surveyTimers.get(`${cohort.guildId}:${hub.key}`));
      surveyTimers.delete(`${cohort.guildId}:${hub.key}`);
    }
    return message.reply({ content: `✅ ${hub.label} leader survey is now ${command.mode}.`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'target') {
    const value = Number(String(command.value || '').replace(/^jobs?\s+/i, ''));
    if (!Number.isInteger(value) || value < 1 || value > 20) throw new Error('Daily hub job target must be a whole number from 1 to 20');
    saved.jobTarget = value;
    await saveConfig(cohort, config);
    return message.reply({ content: `✅ ${hub.label} daily job-sharing target is now ${value}.`, allowedMentions: { parse: [] } });
  }
  if (['rules', 'activities'].includes(command.action)) {
    if (command.value.length < 5 || command.value.length > 300) throw new Error('Custom text must be 5–300 characters');
    saved[command.action] = command.value;
    await saveConfig(cohort, config);
    return message.reply({ content: `✅ ${hub.label} ${command.action} updated.`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'announce') {
    await postGuidance(channel, hub, saved, cohort.timezone);
    return message.reply({ content: `✅ Guidance posted in <#${channel.id}>.`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'report') {
    const result = await postWeeklyReport(guild, cohort, hub, saved);
    return message.reply({ content: `✅ Weekly report posted: ${result.activeCount}/${result.eligible} participants active.`, allowedMentions: { parse: [] } });
  }
  if (command.action === 'leaders') {
    if (command.mode === 'set') {
      const count = Number(command.value);
      if (!Number.isInteger(count) || count < 1 || count > 4) throw new Error('Leader slots must be 1–4');
      saved.leaderCount = count;
      await saveConfig(cohort, config);
      return message.reply({ content: `✅ ${hub.label} leader slots set to ${count}.`, allowedMentions: { parse: [] } });
    }
    const leaderRole = guild.roles.cache.get(saved.leaderRoleId);
    if (!leaderRole) throw new Error('Leader role is missing; run the enable command to repair it');
    if (command.mode === 'clear') {
      for (const member of leaderRole.members.values()) await member.roles.remove(leaderRole, 'Regional leaders cleared by supervisor');
      return message.reply({ content: `✅ ${hub.label} leader appointments cleared; history and survey responses remain.`, allowedMentions: { parse: [] } });
    }
    let selected;
    let applications = [];
    if (command.mode === 'auto') {
      applications = await loadApplications(cohort, hub.key);
      const members = await fetchGuildMembers(guild);
      selected = rankCommitments(applications).filter(item => {
        const member = members.get(String(item.discordId));
        return member && !member.user.bot && !cohort.supervisorIds.includes(member.id) && hasHubAccess(member, hub, guild);
      }).slice(0, saved.leaderCount).map(item => String(item.discordId));
      if (!selected.length) throw new Error('No eligible survey applications are available');
    } else if (command.mode === 'appoint') {
      selected = [...message.mentions.members.keys()];
      if (!selected.length) selected = [...command.value.matchAll(/\b(\d{15,22})\b/g)].map(match => match[1]);
    } else throw new Error('Use `leaders set`, `leaders auto`, `leaders appoint`, or `leaders clear`');
    const appointed = await replaceLeaders(guild, cohort, saved, selected);
    if (command.mode === 'auto') {
      saved.surveyOpen = false;
      saved.surveyAutoAt = '';
      await saveConfig(cohort, config);
      const timerKey = `${cohort.guildId}:${hub.key}`;
      if (surveyTimers.has(timerKey)) clearTimeout(surveyTimers.get(timerKey));
      surveyTimers.delete(timerKey);
    }
    await postLeaderAnnouncement(channel, hub, appointed, applications,
      Math.max(0, saved.leaderCount - appointed.length));
    return message.reply({ content: `✅ Replaced the ${hub.label} leader list with ${appointed.length} member(s).`, allowedMentions: { parse: [] } });
  }
  throw new Error('Unknown regional command; run `!regional` for status');
}

function postMarkerKey(cohort, mode, hubKey) {
  return `regional_post_v1_${cohort.guildId}_${mode}_${hubKey}`;
}

function programDue(lastDate, days, today) {
  if (!lastDate) return true;
  const previous = Date.parse(`${lastDate}T00:00:00Z`);
  const current = Date.parse(`${today}T00:00:00Z`);
  return Number.isFinite(previous) && Number.isFinite(current) && current - previous >= days * 86400000;
}

async function generateAiChallenge(source) {
  const safeSource = String(source || '').trim().slice(0, 1000);
  if (!safeSource) throw new Error('AI challenge source is not configured');
  try {
    const result = await askJson([
      { role: 'system', content: 'Create one safe, practical employment-bootcamp team challenge. Return JSON only with short string fields: title and detail. Do not include private data, medical claims, harassment, or dangerous instructions. Detail must include deliverable and fair completion criteria.' },
      { role: 'user', content: `Course or resource context:\n${safeSource}` },
    ]);
    if (String(result?.title || '').trim().length >= 3 && String(result?.detail || '').trim().length >= 10) {
      return { title: String(result.title).slice(0, 180), detail: String(result.detail).slice(0, 1800) };
    }
  } catch (error) {
    console.warn('[regional] AI challenge generation fell back safely:', error.message);
  }
  return {
    title: 'Resource-to-Result Team Sprint',
    detail: `Study one useful section of the configured resource, build or practise one concrete output, and share: (1) what you used, (2) the result, and (3) one lesson. Leaders form small teams and verify useful completion.`,
  };
}

async function runOptionalPrograms(config, cohort, guild, today) {
  const enabled = Object.values(config.hubs || {}).filter(item => item.enabled);
  if (!enabled.length) return false;
  config.programs ||= {};
  let changed = false;
  const pollProgram = config.programs.autoPoll;
  if (pollProgram?.enabled && programDue(pollProgram.lastDate, Number(pollProgram.days) || 7, today)) {
    const item = AUTO_POLLS[(Number(pollProgram.index) || 0) % AUTO_POLLS.length];
    let posted = 0;
    for (const saved of enabled) {
      const channel = guild.channels.cache.get(saved.channelId);
      if (channel?.isTextBased?.()) {
        try { await postPoll(channel, item.question, item.options); posted += 1; }
        catch (error) { console.error(`[regional] poll failed for ${saved.label}:`, error.message); }
      }
    }
    if (posted) {
      pollProgram.lastDate = today;
      pollProgram.index = ((Number(pollProgram.index) || 0) + 1) % AUTO_POLLS.length;
      changed = true;
    }
  }
  const aiProgram = config.programs.aiChallenge;
  if (aiProgram?.enabled && programDue(aiProgram.lastDate, Number(aiProgram.days) || 7, today)) {
    if (!String(aiProgram.source || '').trim()) {
      console.warn(`[regional] ${cohort.name} AI challenges enabled without a source; skipped safely`);
    } else {
      const challenge = await generateAiChallenge(aiProgram.source);
      let posted = 0;
      for (const saved of enabled) {
        const hub = hubFromSaved(saved);
        const channel = guild.channels.cache.get(saved.channelId);
        if (hub && channel?.isTextBased?.()) {
          try { await postChallenge(channel, hub, challenge.title, challenge.detail, aiProgram.source.slice(0, 300)); posted += 1; }
          catch (error) { console.error(`[regional] AI challenge failed for ${saved.label}:`, error.message); }
        }
      }
      if (posted) { aiProgram.lastDate = today; changed = true; }
    }
  }
  return changed;
}

async function runScheduled(client, cohort, mode) {
  const automation = mode === 'report' ? 'regionalreport' : 'regional';
  if (!(await isOn(cohort, automation)) || !(await isScheduledToday(cohort, automation))) return;
  const guild = client.guilds.cache.get(cohort.guildId);
  if (!guild) return;
  const today = dateKeyInZone(cohort.timezone);
  const config = await loadConfig(cohort);
  if (mode === 'daily' && await runOptionalPrograms(config, cohort, guild, today)) {
    await saveConfig(cohort, config);
  }
  for (const saved of Object.values(config.hubs).filter(item => item.enabled)) {
    try {
      if (saved.surveyOpen && saved.surveyAutoAt &&
          new Date(saved.surveyAutoAt).getTime() <= Date.now()) {
        await finalizeLeaderSurvey(client, cohort, saved.key);
      }
      const hub = hubFromSaved(saved);
      const channel = guild.channels.cache.get(saved.channelId) ||
        await guild.channels.fetch(saved.channelId).catch(() => null);
      if (!hub || !channel?.isTextBased?.()) continue;
      const markerKey = postMarkerKey(cohort, mode, hub.key);
      const marker = await appsScriptGet(cohort, { action: 'getstate', k: markerKey }, { label: 'Regional post completion read' });
      if (String(marker.value || '') === today) continue;
      if (mode === 'report') await postWeeklyReport(guild, cohort, hub, saved);
      else await postGuidance(channel, hub, saved, cohort.timezone);
      await appsScriptPost(cohort, { action: 'setState', k: markerKey, v: today }, {
        idempotent: true, label: 'Regional post completion write',
      });
    } catch (error) {
      console.error(`[regional] ${cohort.name} ${mode} failed for ${saved.label || saved.key}:`, error.message);
    }
  }
}

async function restoreSurveyTimers(client) {
  for (const cohort of cohorts) {
    try {
      const config = await loadConfig(cohort);
      for (const saved of Object.values(config.hubs).filter(item =>
        item.enabled && item.surveyOpen && item.surveyAutoAt)) {
        scheduleSurveyFinalization(client, cohort, saved.key, saved.surveyAutoAt);
      }
    } catch (error) {
      console.error(`[regional] ${cohort.name} survey timer recovery failed:`, error.message);
    }
  }
}

async function registerRegionalSlashCommands(client) {
  const definition = new SlashCommandBuilder()
    .setName('regional')
    .setDescription('Open the private regional hub control panel')
    .setDMPermission(false)
    .toJSON();
  for (const cohort of cohorts) {
    try {
      const guild = client.guilds.cache.get(cohort.guildId) || await client.guilds.fetch(cohort.guildId);
      const commands = await guild.commands.fetch();
      const existing = commands.find(command => command.name === definition.name);
      if (existing) await guild.commands.edit(existing.id, definition);
      else await guild.commands.create(definition);
    } catch (error) {
      console.error(`[regional] ${cohort.name} slash command registration failed:`, error.message);
    }
  }
}

function regionalSupervisor(interaction, cohort) {
  return cohort && cohort.supervisorIds.includes(interaction.user.id) &&
    interaction.channelId === cohort.channels.supervisor;
}

function modalTargets(config, value) {
  const raw = String(value || '').trim();
  if (hubToken(raw) === 'all') return Object.values(config.hubs || {}).filter(item => item.enabled);
  const results = [];
  for (const part of raw.split(',').map(item => item.trim()).filter(Boolean)) {
    const hub = resolveConfiguredHub(config, part);
    const saved = hub && config.hubs[hub.key];
    if (saved?.enabled && !results.some(item => item.key === saved.key)) results.push(saved);
  }
  return results;
}

module.exports = function registerRegionalHubs(client) {
  for (const cohort of cohorts) {
    scheduleAtSetting(cohort, 'regional-daily', 'regionaldailytime', () => runScheduled(client, cohort, 'daily'), { graceMinutes: 30 });
    scheduleAtSetting(cohort, 'regional-weekly', 'regionalweeklytime', () => runScheduled(client, cohort, 'report'), { graceMinutes: 30 });
  }
  const initialize = async () => {
    await restoreSurveyTimers(client);
    await registerRegionalSlashCommands(client);
  };
  if (client.isReady?.()) initialize();
  else client.once('clientReady', initialize);

  client.on('messageCreate', async message => {
    if (message.author.bot || !message.guildId) return;
    const command = parseRegionalCommand(message.content);
    if (!command) return;
    const cohort = cohorts.find(item => item.guildId === message.guildId);
    if (!cohort || !cohort.supervisorIds.includes(message.author.id)) return;
    if (message.channelId !== cohort.channels.supervisor) {
      await message.reply({ content: `Run regional controls in <#${cohort.channels.supervisor}>.`, allowedMentions: { parse: [] } });
      return;
    }
    try { await handleCommand(client, message, cohort, command); }
    catch (error) { await message.reply({ content: `❌ Regional hub action stopped safely: ${error.message.slice(0, 500)}`, allowedMentions: { parse: [] } }); }
  });

  client.on('interactionCreate', async interaction => {
    if (interaction.isChatInputCommand?.() && interaction.commandName === 'regional') {
      const cohort = cohorts.find(item => item.guildId === interaction.guildId);
      if (!regionalSupervisor(interaction, cohort)) {
        return interaction.reply({ content: `Use this command as a configured supervisor in the private bot-admin channel.`, ephemeral: true }).catch(() => {});
      }
      return interaction.reply(controlPanel(cohort)).catch(() => {});
    }
    if (!interaction.customId?.startsWith('rhub:')) return;
    const [prefix, action, guildId, hubKey] = interaction.customId.split(':');
    if (prefix !== 'rhub' || interaction.guildId !== guildId) return;
    const cohort = cohorts.find(item => item.guildId === guildId);
    if (action === 'panel' && interaction.isStringSelectMenu()) {
      if (!regionalSupervisor(interaction, cohort)) return interaction.reply({ content: 'This control panel is private to configured supervisors in bot-admin.', ephemeral: true }).catch(() => {});
      const selected = interaction.values[0];
      if (['routine', 'poll', 'challenge', 'merge'].includes(selected)) {
        return interaction.showModal(adminModal(selected, cohort)).catch(() => {});
      }
      await interaction.deferUpdate().catch(() => {});
      try {
        const config = await loadConfig(cohort);
        return interaction.editReply({
          embeds: [new EmbedBuilder().setTitle(`Regional Hubs — ${cohort.name}`).setColor(0x3498db)
            .setDescription(statusLines(config).join('\n'))],
          components: controlPanel(cohort).components, allowedMentions: { parse: [] },
        });
      } catch (error) {
        return interaction.editReply({ content: `❌ ${error.message.slice(0, 400)}`, embeds: [], components: [] }).catch(() => {});
      }
    }
    if (action.startsWith('admin') && interaction.isModalSubmit()) {
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      if (!regionalSupervisor(interaction, cohort)) return interaction.editReply('This control is private to configured supervisors in bot-admin.').catch(() => {});
      try {
        const config = await loadConfig(cohort);
        const kind = action.slice('admin'.length);
        const targetText = interaction.fields.getTextInputValue('targets');
        if (kind === 'merge') {
          const result = await mergeHubs(client, interaction.guild, cohort, config,
            targetText.split(',').map(item => item.trim()).filter(Boolean));
          return interaction.editReply(`✅ Merged into <#${result.result.channel.id}>. Old channels remain as read-only history.`);
        }
        const targets = modalTargets(config, targetText);
        if (!targets.length) throw new Error('No enabled hub matched. Use `all` or comma-separated enabled hub keys');
        let posted = 0;
        const warnings = [];
        for (const saved of targets) {
          const hub = hubFromSaved(saved);
          const channel = interaction.guild.channels.cache.get(saved.channelId);
          if (!hub || !channel?.isTextBased?.()) continue;
          if (kind === 'routine') {
            const result = await upsertRoutine(channel, cohort, hub, saved);
            if (!result.pinned) warnings.push(`${hub.label}: could not pin`);
          } else if (kind === 'poll') {
            await postPoll(channel, interaction.fields.getTextInputValue('question'), interaction.fields.getTextInputValue('options'));
          } else if (kind === 'challenge') {
            await postChallenge(channel, hub, interaction.fields.getTextInputValue('title'), interaction.fields.getTextInputValue('detail'));
          }
          posted += 1;
        }
        if (kind === 'routine') await saveConfig(cohort, config);
        return interaction.editReply(`✅ ${kind} posted/refreshed in ${posted}/${targets.length} hub(s).${warnings.length ? `\n⚠️ ${warnings.join('; ')}` : ''}`);
      } catch (error) {
        return interaction.editReply(`❌ Regional action stopped safely: ${error.message.slice(0, 500)}`).catch(() => {});
      }
    }
    if (action.startsWith('setup')) {
      const session = setupSessions.get(hubKey);
      if (!cohort || !session || session.expiresAt < Date.now() ||
          session.guildId !== guildId || session.messageId !== interaction.message?.id) {
        return interaction.reply({ content: 'This setup approval expired. Run `!regional setup` again.', ephemeral: true }).catch(() => {});
      }
      if (interaction.user.id !== session.userId || !cohort.supervisorIds.includes(interaction.user.id)) {
        return interaction.reply({ content: 'Only the supervisor who opened this setup can approve it.', ephemeral: true }).catch(() => {});
      }
      try {
        if (action === 'setupselect' && interaction.isStringSelectMenu()) {
          session.selected = [...interaction.values];
          return interaction.update({ components: setupComponents(session) });
        }
        if (action === 'setupcancel' && interaction.isButton()) {
          setupSessions.delete(session.id);
          return interaction.update({
            embeds: [{ title: 'Regional setup cancelled', description: 'No hubs or settings were changed.', color: 0x95a5a6 }],
            components: [], allowedMentions: { parse: [] },
          });
        }
        if (action === 'setupapprove' && interaction.isButton()) {
          return completeSetupWizard(client, interaction, cohort, session, false);
        }
        if (action === 'setupall' && interaction.isButton()) {
          return completeSetupWizard(client, interaction, cohort, session, true);
        }
      } catch (error) {
        return interaction.reply({ content: `❌ Regional setup stopped safely: ${error.message.slice(0, 400)}`, ephemeral: true }).catch(() =>
          interaction.editReply({ content: `❌ Regional setup stopped safely: ${error.message.slice(0, 400)}` }).catch(() => {}));
      }
      return;
    }
    if (!cohort) return interaction.reply({ content: 'This regional survey belongs to an unavailable server.', ephemeral: true }).catch(() => {});
    if (action === 'apply' && interaction.isButton()) {
      const instantHub = resolveHub(hubKey) || { key: hubKey, kind: 'merged', label: 'Regional', roleNames: [] };
      return interaction.showModal(surveyModal(cohort, instantHub)).catch(() => {});
    }
    if (['activity', 'support'].includes(action) && interaction.isButton()) {
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      try {
        const config = await loadConfig(cohort);
        const hub = hubFromSaved(config.hubs[hubKey]);
        const saved = hub && config.hubs[hub.key];
        if (!hub || !saved?.enabled || interaction.channelId !== saved.channelId ||
            !hasHubAccess(interaction.member, hub, interaction.guild)) throw new Error('This button is not active for your current hub');
        const cooldownKey = `${guildId}:${hubKey}:${interaction.user.id}:${action}`;
        const last = supportCooldowns.get(cooldownKey) || 0;
        if (Date.now() - last < 30 * 60 * 1000) throw new Error('Your request was already shared recently. Please give the group time to respond');
        supportCooldowns.set(cooldownKey, Date.now());
        if (action === 'activity') {
          await interaction.channel.send({
            content: '🎲 **Quick group activity requested:** choose a 15-minute mock interview, outreach sprint, project review, or English practice. A leader or volunteer can start one now.',
            allowedMentions: { parse: [] },
          });
          return interaction.editReply('✅ A neutral group-activity request was posted without pinging everyone.');
        }
        await interaction.channel.send({
          content: '💛 **Peer check-in requested:** someone in this hub would appreciate kind company or a supportive group conversation. Please listen respectfully and avoid diagnosing or pressuring anyone. This is peer support, not professional care; urgent safety concerns should go to a trusted person or local emergency service.',
          allowedMentions: { parse: [] },
        });
        return interaction.editReply('✅ An anonymous peer-support request was posted. Your identity and reason were not shared.');
      } catch (error) {
        return interaction.editReply(`❌ ${error.message.slice(0, 400)}`).catch(() => {});
      }
    }
    if (action === 'submit' && interaction.isModalSubmit()) {
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
    }
    try {
      const config = await loadConfig(cohort);
      const hub = hubFromSaved(config.hubs[hubKey]) || resolveHub(hubKey);
      if (!hub) throw new Error('This regional survey is invalid');
      const saved = config.hubs[hub.key];
      if (!saved?.enabled || !saved.surveyOpen) throw new Error('This leader survey is closed');
      const member = interaction.member;
      if (!member || !hasHubAccess(member, hub, interaction.guild)) throw new Error('You do not currently have access to this regional hub');
      if (action === 'submit' && interaction.isModalSubmit()) {
        const hours = Number(interaction.fields.getTextInputValue('hours'));
        const jobs = Number(interaction.fields.getTextInputValue('jobs'));
        if (!Number.isInteger(hours) || hours < 1 || hours > 60 || !Number.isInteger(jobs) || jobs < 1 || jobs > 20) {
          throw new Error('Hours must be 1–60 and jobs/day must be 1–20 whole numbers');
        }
        await saveApplication(cohort, hub.key, {
          discordId: interaction.user.id, hours, jobs, submittedAt: new Date().toISOString(),
        });
        return interaction.editReply({
          content: `✅ Commitment saved: **${hours} hours/week** and **${jobs} useful jobs/day**. These two values may be published if you are appointed. You can submit again to update them.`,
          allowedMentions: { parse: [] },
        });
      }
    } catch (error) {
      if (interaction.deferred || interaction.replied) {
        return interaction.editReply({ content: `❌ ${error.message.slice(0, 400)}` }).catch(() => {});
      }
      return interaction.reply({ content: `❌ ${error.message.slice(0, 400)}`, ephemeral: true }).catch(() => {});
    }
  });
};

module.exports.HUB_DIVISIONS = HUB_DIVISIONS;
module.exports.REMOTE_ACCESS_ROLES = REMOTE_ACCESS_ROLES;
module.exports.accessRoleNames = accessRoleNames;
module.exports.buildSetupRows = buildSetupRows;
module.exports.channelName = channelName;
module.exports.classifyHubMessage = classifyHubMessage;
module.exports.defaultLeaderCount = defaultLeaderCount;
module.exports.enabledTargets = enabledTargets;
module.exports.hasHubAccess = hasHubAccess;
module.exports.hubFromSaved = hubFromSaved;
module.exports.loadConfig = loadConfig;
module.exports.mergedHub = mergedHub;
module.exports.parseRegionalCommand = parseRegionalCommand;
module.exports.parsePollOptions = parsePollOptions;
module.exports.programDue = programDue;
module.exports.rankCommitments = rankCommitments;
module.exports.resolveHub = resolveHub;
module.exports.routineForDay = routineForDay;
module.exports.setupRecommendedKeys = setupRecommendedKeys;
module.exports.WEEKLY_ROUTINE = WEEKLY_ROUTINE;
