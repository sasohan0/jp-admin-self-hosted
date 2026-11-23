'use strict';

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { cohorts } = require('./config');
const { appsScriptGet, appsScriptPost } = require('./apps-script-api');
const { isOn } = require('./automations');
const { fetchGuildMembers } = require('./discord-members');
const { getRoster, isExcluded } = require('./roster');
const { reportError } = require('./reporter');
const { scheduleAtSetting } = require('./runtime-schedule');
const { isScheduledToday } = require('./scheduler');
const { resolveChannel } = require('./settings');
const { assessmentScore, normalizeTopic, questionSet, SOURCE_CATALOG } = require('./interview-assessment');
const { referralWeek } = require('./weekly-ranking');

const NOTEBOOK_VIDEO = 'https://drive.google.com/file/d/1FcIV2cXGQiAW3UvVhV0YTLaIY-J8hkBw/view?usp=drivesdk';
const NOTEBOOK = 'https://notebook.google.com/notebook/e88afd42-9b3b-4df4-8444-c752ceaa7357';
const SPEAK_VIDEO = 'https://drive.google.com/file/d/17HFqvttK1Mosoxg0ot95P9LjF8xBclDa/view?usp=drivesdk';
const SPEAK_MORE = 'https://chatgpt.com/g/g-6a001f14177c8191a786e3037582ad33-speak-more';
const BATCH_SIZE = 10;

function cohortForGuild(guildId) {
  return cohorts.find(cohort => cohort.guildId === guildId);
}

function isSupervisor(cohort, userId) {
  return Boolean(cohort && cohort.supervisorIds.includes(userId));
}

function interviewSourcesText() {
  return SOURCE_CATALOG.map(source => `• [${source.topic}](${source.url})`).join('\n');
}

function preparationPayload(cohort, students, range, catchup = false) {
  const mentions = students.map(student => `<@${student.discordId}>`).join(' ');
  return {
    content: mentions,
    allowedMentions: { users: students.map(student => String(student.discordId)), parse: [] },
    embeds: [new EmbedBuilder()
      .setColor(catchup ? 0xe67e22 : 0x3498db)
      .setTitle(`${catchup ? 'Final preparation call' : 'Mock interview preparation'} — ${cohort.name}`)
      .setDescription([
        `These ${students.length} student(s) should prepare for this week’s structured mock interview (${range.start}–${range.end}).`,
        'The mentor uses the same scored dimensions for everyone: technical evidence, interpersonal/soft skills, and English communication.',
        '',
        `**NotebookLM guide video:** ${NOTEBOOK_VIDEO}`,
        `**Copy the NotebookLM notebook:** ${NOTEBOOK}`,
        `**Speak More guide video:** ${SPEAK_VIDEO}`,
        `**Speak More practice tool:** ${SPEAK_MORE}`,
        '',
        '**Technical question-and-answer sources**',
        interviewSourcesText(),
        '',
        'Prepare honestly: understand every answer, explain trade-offs, and disclose AI assistance. Do not memorize wording you cannot defend.',
      ].join('\n').slice(0, 4096))
      .setFooter({ text: catchup ? 'Final reminder before Wednesday’s 5:30 PM Top 10 calculation.' : 'Ten students are selected in each daily preparation batch.' })],
  };
}

async function weeklyInput(cohort, range) {
  return appsScriptGet(cohort, {
    action: 'weeklytopinput', start: range.start, end: range.end, guildId: cohort.guildId,
  }, { label: 'Mock interview weekly input', timeoutMs: 120000 });
}

async function eligibleStudents(client, cohort, range) {
  const guild = await client.guilds.fetch(cohort.guildId);
  const [members, roster, input] = await Promise.all([
    fetchGuildMembers(guild), getRoster(cohort, true), weeklyInput(cohort, range),
  ]);
  const current = new Set([...members.values()]
    .filter(member => !member.user?.bot && !cohort.supervisorIds.includes(member.id))
    .map(member => String(member.id)));
  const assessed = new Set((input.students || []).filter(student => student.mockInterviewComplete)
    .map(student => String(student.discordId)));
  return roster.filter(student => current.has(String(student.discordId)) && !isExcluded(cohort, student))
    .map(student => ({ ...student, discordId: String(student.discordId) }))
    .filter(student => /^\d{15,22}$/.test(student.discordId))
    .sort((a, b) => a.discordId.localeCompare(b.discordId))
    .map(student => ({ ...student, assessed: assessed.has(student.discordId) }));
}

async function postPreparation(client, cohort, options = {}) {
  const range = referralWeek(new Date(), cohort.timezone);
  const students = await eligibleStudents(client, cohort, range);
  const remaining = students.filter(student => !student.assessed);
  const weekday = new Date(`${range.end}T00:00:00Z`).getUTCDay();
  const chosen = options.catchup ? remaining : students.slice(weekday * BATCH_SIZE, weekday * BATCH_SIZE + BATCH_SIZE)
    .filter(student => !student.assessed);
  const channelId = await resolveChannel(cohort, 'channel_workshop', cohort.channels.workshop);
  const channel = await client.channels.fetch(channelId);
  if (!chosen.length) return { posted: 0, remaining: remaining.length, channelId };
  const chunks = options.catchup
    ? Array.from({ length: Math.ceil(chosen.length / BATCH_SIZE) }, (_, index) => chosen.slice(index * BATCH_SIZE, index * BATCH_SIZE + BATCH_SIZE))
    : [chosen];
  for (const chunk of chunks) await channel.send(preparationPayload(cohort, chunk, range, options.catchup));
  return { posted: chosen.length, remaining: Math.max(0, remaining.length - chosen.length), channelId };
}

async function postSelectedPreparation(client, cohort, discordIds) {
  const range = referralWeek(new Date(), cohort.timezone);
  const eligible = await eligibleStudents(client, cohort, range);
  const wanted = new Set(discordIds.map(String));
  const chosen = eligible.filter(student => wanted.has(student.discordId) && !student.assessed);
  const skipped = eligible.filter(student => wanted.has(student.discordId) && student.assessed).map(student => student.name);
  const unknown = [...wanted].filter(id => !eligible.some(student => student.discordId === id));
  const channelId = await resolveChannel(cohort, 'channel_workshop', cohort.channels.workshop);
  if (chosen.length) {
    const channel = await client.channels.fetch(channelId);
    for (let index = 0; index < chosen.length; index += BATCH_SIZE) {
      await channel.send(preparationPayload(cohort, chosen.slice(index, index + BATCH_SIZE), range, false));
    }
  }
  return { posted: chosen.length, skipped, unknown, channelId };
}

async function rosterStudent(cohort, discordId) {
  const roster = await getRoster(cohort, true);
  return roster.find(student => String(student.discordId) === String(discordId) && !isExcluded(cohort, student)) || null;
}

function questionPanel(member, range, topic) {
  const set = questionSet({ weekStart: range.start, discordId: member.id, topic });
  const questions = set.questions.map((item, index) => [
    `**${index + 1}. ${item.dimension}:** ${item.question}`,
    `Key points: ${item.keyPoints.join(' · ')}`,
    item.source ? `Source: [${item.source.topic}](${item.source.url})` : '',
  ].filter(Boolean).join('\n')).join('\n\n');
  return {
    set,
    payload: {
      embeds: [new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle(`Private mock interview guide — ${member.displayName}`)
        .setDescription(questions.slice(0, 4096))
        .addFields({ name: 'Scoring', value: 'Technical /10 (MERN, AI/prompting, project evidence, debugging/deployment) · Interpersonal /10 · English /10. The weighted interview result is /60.' })
        .setFooter({ text: `Question set ${set.id} · ${range.start} · ${set.topic}` })],
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder()
        .setCustomId(`mockscore:${member.id}:${range.start}:${set.topic}:${set.id}`)
        .setLabel('Score interview').setStyle(ButtonStyle.Primary))],
      allowedMentions: { parse: [] },
    },
  };
}

function scoreModal(customId, displayName) {
  return new ModalBuilder().setCustomId(customId.replace(/^mockscore:/, 'mocksubmit:'))
    .setTitle(`Score ${String(displayName || 'student').slice(0, 35)}`)
    .addComponents(
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('technical').setLabel('Technical score (0-10)').setStyle(TextInputStyle.Short).setRequired(true)),
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('interpersonal').setLabel('Interpersonal / soft skills (0-10)').setStyle(TextInputStyle.Short).setRequired(true)),
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('english').setLabel('English communication (0-10)').setStyle(TextInputStyle.Short).setRequired(true)),
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('strengths').setLabel('Evidence-based strengths').setStyle(TextInputStyle.Paragraph).setMaxLength(600).setRequired(true)),
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('weaknesses').setLabel('Weaknesses and next action').setStyle(TextInputStyle.Paragraph).setMaxLength(600).setRequired(true)),
    );
}

async function findPublishedMessage(channel, assessmentId) {
  try {
    const messages = await channel.messages.fetch({ limit: 100 });
    return messages.find(message => message.author?.id === channel.client.user.id &&
      message.embeds.some(embed => String(embed.footer?.text || '').includes(`Assessment ${assessmentId}`))) || null;
  } catch { return null; }
}

async function publishAssessment(client, cohort, student, assessmentId, scored, topic) {
  const channelId = await resolveChannel(cohort, 'channel_workshop', cohort.channels.workshop);
  const channel = await client.channels.fetch(channelId);
  let message = await findPublishedMessage(channel, assessmentId);
  if (!message) {
    message = await channel.send({
      content: `<@${student.discordId}>`,
      allowedMentions: { users: [String(student.discordId)], parse: [] },
      embeds: [new EmbedBuilder()
        .setColor(scored.weighted >= 51 ? 0xf1c40f : scored.weighted >= 42 ? 0x2ecc71 : scored.weighted >= 30 ? 0xf1c40f : 0xe57373)
        .setTitle(`Mock interview result — ${student.name}`)
        .setDescription(scored.feedback)
        .addFields(
          { name: 'Technical', value: `${scored.technical}/10`, inline: true },
          { name: 'Interpersonal', value: `${scored.interpersonal}/10`, inline: true },
          { name: 'English', value: `${scored.english}/10`, inline: true },
          { name: 'Interview contribution', value: `${scored.weighted}/60`, inline: true },
          { name: 'Preparation topic', value: topic, inline: true },
        )
        .setFooter({ text: `Assessment ${assessmentId} · Scores are one input to Wednesday’s Top 10.` })],
    });
  }
  await appsScriptPost(cohort, {
    action: 'markMockInterviewPublished', guildId: cohort.guildId,
    assessmentId, publicMessageId: message.id,
  }, { idempotent: true, label: 'Mock interview publication checkpoint' });
  return message;
}

async function saveAssessment(client, cohort, interaction, parts) {
  const [, discordId, weekStart, topic, questionSetId] = parts;
  const range = referralWeek(new Date(), cohort.timezone);
  if (range.start !== weekStart) throw new Error('This score panel belongs to an older week; start a fresh mock interview');
  const student = await rosterStudent(cohort, discordId);
  if (!student) throw new Error('Student is not a current verified active roster member');
  const scored = assessmentScore({
    topic,
    technical: interaction.fields.getTextInputValue('technical'),
    interpersonal: interaction.fields.getTextInputValue('interpersonal'),
    english: interaction.fields.getTextInputValue('english'),
    strengths: interaction.fields.getTextInputValue('strengths'),
    weaknesses: interaction.fields.getTextInputValue('weaknesses'),
  });
  const assessmentId = `${weekStart}-${discordId}`;
  const saved = await appsScriptPost(cohort, {
    action: 'saveMockInterviewScore', guildId: cohort.guildId, weekStart, weekEnd: range.publicationEnd,
    assessmentId, date: range.end, discordId, email: student.email, name: student.name,
    topic, technical: scored.technical, interpersonal: scored.interpersonal, english: scored.english,
    feedback: scored.feedback, strengths: interaction.fields.getTextInputValue('strengths'),
    weaknesses: interaction.fields.getTextInputValue('weaknesses'), questionSetId, mentorId: interaction.user.id,
  }, { idempotent: true, label: 'Mock interview score save' });
  if (!saved.alreadyPublished) await publishAssessment(client, cohort, student, assessmentId, scored, topic);
  return { student, scored, alreadyPublished: saved.alreadyPublished };
}

module.exports = function registerMockInterviews(client) {
  for (const cohort of cohorts) {
    scheduleAtSetting(cohort, 'mockinterviews', 'mockinterviewtime', async () => {
      if (!(await isOn(cohort, 'mockinterviews')) || !(await isScheduledToday(cohort, 'mockinterviews'))) return;
      await postPreparation(client, cohort);
    });
    scheduleAtSetting(cohort, 'mockinterviewcatchup', 'mockinterviewcatchuptime', async () => {
      if (!(await isOn(cohort, 'mockinterviews')) || !(await isScheduledToday(cohort, 'mockinterviewcatchup'))) return;
      await postPreparation(client, cohort, { catchup: true });
    });
  }

  client.on('messageCreate', async message => {
    if (message.author.bot) return;
    const cohort = cohortForGuild(message.guildId);
    if (!isSupervisor(cohort, message.author.id)) return;
    if (message.channelId !== cohort.channels.supervisor) return;
    const content = message.content.trim();
    const prep = content.match(/^!mockinterview\s+(prepare|catchup|status)$/i);
    if (prep) {
      try {
          const range = referralWeek(new Date(), cohort.timezone);
        if (prep[1].toLowerCase() === 'status') {
          const input = await weeklyInput(cohort, range);
          return message.reply({ content: `Mock interviews ${range.start}–${range.end}: **${Number(input.assessed) || 0} assessed**, **${(input.unassessed || []).length} pending**.`, allowedMentions: { parse: [] } });
        }
        const result = await postPreparation(client, cohort, { catchup: prep[1].toLowerCase() === 'catchup' });
        return message.reply({ content: `✅ Preparation posted for **${result.posted}** student(s) in <#${result.channelId}>; **${result.remaining}** remain.`, allowedMentions: { parse: [] } });
      } catch (error) { return message.reply(`❌ Mock interview preparation failed safely: ${String(error.message).slice(0, 300)}`); }
    }
    const selected = content.match(/^!mockinterview\s+mention\s+(.+)$/i);
    if (selected) {
      const ids = [...selected[1].matchAll(/<@!?(\d{15,22})>|\b(\d{15,22})\b/g)]
        .map(match => match[1] || match[2]);
      if (!ids.length) return message.reply('Mention or paste at least one student Discord ID.');
      try {
        const result = await postSelectedPreparation(client, cohort, [...new Set(ids)]);
        return message.reply({
          content: `✅ Mentioned **${result.posted}** pending student(s) in <#${result.channelId}>. Already scored this week: **${result.skipped.length}**; not eligible/current: **${result.unknown.length}**.`,
          allowedMentions: { parse: [] },
        });
      } catch (error) { return message.reply(`❌ Selected preparation failed safely: ${String(error.message).slice(0, 300)}`); }
    }
    const start = content.match(/^!mockinterview\s+(?:<@!?(\d{15,22})>|(\d{15,22}))(?:\s+(.+))?$/i);
    if (start) {
      try {
        const userId = start[1] || start[2];
        const member = await message.guild.members.fetch(userId);
        if (!await rosterStudent(cohort, userId)) return message.reply('That member is not a current verified active student.');
        const range = referralWeek(new Date(), cohort.timezone);
        const input = await weeklyInput(cohort, range);
        if ((input.students || []).some(student => String(student.discordId) === userId && student.mockInterviewComplete)) {
          return message.reply('That student already has a saved mock-interview score this week, so no duplicate interview panel or mention was created.');
        }
        const topic = normalizeTopic(start[3] || member.roles.cache.map(role => role.name).join(' '));
        const panel = questionPanel(member, range, topic);
        return message.reply(panel.payload);
      } catch (error) { return message.reply(`❌ Could not start the mock interview: ${String(error.message).slice(0, 300)}`); }
    }
    const jobTask = content.match(/^!jobtask\s+(?:<@!?(\d{15,22})>|(\d{15,22}))\s+(\d{1,2})(?:\s*\|\s*(.+))?$/i);
    if (jobTask) {
      try {
        const discordId = jobTask[1] || jobTask[2];
        const student = await rosterStudent(cohort, discordId);
        if (!student) return message.reply('That member is not a current verified active student.');
        const result = await appsScriptPost(cohort, {
          action: 'saveJobTaskOutcome', date: referralWeek(new Date(), cohort.timezone).end,
          email: student.email, name: student.name, discordId, count: Number(jobTask[3]),
          note: jobTask[4] || '', mentorId: message.author.id,
        }, { idempotent: true, label: 'Job task outcome save' });
        return message.reply({ content: `✅ ${student.name}: employer job-task count saved as **${result.count}** for today.`, allowedMentions: { parse: [] } });
      } catch (error) { return message.reply(`❌ Job-task outcome was not saved: ${String(error.message).slice(0, 300)}`); }
    }
    if (/^!mockinterview(?:\s|$)|^!jobtask(?:\s|$)/i.test(content)) {
      return message.reply('Usage: `!mockinterview @student [topic]`, `!mockinterview mention @student...`, `!mockinterview prepare|catchup|status`, or `!jobtask @student <count> | optional evidence note`.');
    }
  });

  client.on('interactionCreate', async interaction => {
    if (!interaction.guildId || (!interaction.isButton() && !interaction.isModalSubmit())) return;
    const cohort = cohortForGuild(interaction.guildId);
    if (!cohort || !isSupervisor(cohort, interaction.user.id) || interaction.channelId !== cohort.channels.supervisor) return;
    if (interaction.isButton() && interaction.customId.startsWith('mockscore:')) {
      const parts = interaction.customId.split(':');
      const member = await interaction.guild.members.fetch(parts[1]).catch(() => null);
      if (!member) return interaction.reply({ content: 'Student is no longer in this server.', ephemeral: true });
      return interaction.showModal(scoreModal(interaction.customId, member.displayName));
    }
    if (interaction.isModalSubmit() && interaction.customId.startsWith('mocksubmit:')) {
      await interaction.deferReply({ ephemeral: true });
      try {
        const result = await saveAssessment(client, cohort, interaction, interaction.customId.split(':'));
        return interaction.editReply(`✅ ${result.student.name} saved: **${result.scored.weighted}/60**${result.alreadyPublished ? ' (the existing public result was kept)' : ' and the feedback was published'}.`);
      } catch (error) {
        reportError(cohort.name, `Mock interview save failed: ${error.message}`);
        return interaction.editReply(`❌ Score was not completed: ${String(error.message).slice(0, 400)}`);
      }
    }
  });
};

module.exports.preparationPayload = preparationPayload;
module.exports.questionPanel = questionPanel;
