// ============================================================
//  outreach.js - outreach channel monitor
//   • logs every student message in #outreach to the Sheet
//   • !backfilloutreach [N days] - reconcile recent history (default 3 days)
//   • !outreachcheck     - run the silent-students ping now
//   • daily cron         - same check automatically
//  In index.js:  require('./outreach')(client);
// ============================================================

const { cohorts } = require('./config');
const { getRoster, identityCoverage, isExcluded, mention, rosterForBackfill, syncMembers } = require('./roster');
const { isOn } = require('./automations');
const { getNumber, resolveChannel } = require('./settings');
const { isScheduledToday } = require('./scheduler');
const { runQuotaTask } = require('./quota-queue');
const { scheduleAtSetting } = require('./runtime-schedule');
const { appsScriptGet, appsScriptPost } = require('./apps-script-api');
const {
  historyWindow,
  historyWindowLabel,
  messageWindowPosition,
  parseHistoryCommand,
} = require('./history-window');
const OUTREACH_BACKFILL_BATCH_SIZE = 25;
const OUTREACH_RETRY_DELAYS_MS = [5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000];
const outreachRetryTimers = new Map();

function dhakaDate(ts, timezone) {
  return new Date(ts).toLocaleDateString('en-CA', { timeZone: timezone }); // yyyy-mm-dd
}

async function post(cohort, body, tries = 5) {
  return appsScriptPost(cohort, body, {
    attempts: tries,
    idempotent: true,
    label: 'Outreach write',
    timeoutMs: 180000,
  });
}

async function get(cohort, params) {
  return appsScriptGet(cohort, params, { label: 'Outreach read' });
}

async function notifyAdmin(client, cohort, text) {
  const admin = await client.channels.fetch(cohort.channels.supervisor).catch(() => null);
  if (!admin?.isTextBased()) return;
  await admin.send({ content: text, allowedMentions: { parse: [] } }).catch(() => {});
}

function outreachRetryDelay(attempt) {
  return OUTREACH_RETRY_DELAYS_MS[Math.min(
    OUTREACH_RETRY_DELAYS_MS.length - 1,
    Math.max(0, Number(attempt || 1) - 1),
  )];
}

function scheduleOutreachRetry(client, cohort, attempt = 1) {
  const key = String(cohort.guildId);
  if (outreachRetryTimers.has(key) || attempt > OUTREACH_RETRY_DELAYS_MS.length) return false;
  const delay = outreachRetryDelay(attempt);
  const timer = setTimeout(async () => {
    outreachRetryTimers.delete(key);
    let result;
    try {
      result = await runQuotaTask(`outreach-recovery:${cohort.guildId}`, () =>
        runOutreachCheck(client, cohort, false, { notifyFailure: false }));
    } catch (error) {
      result = { ok: false, error, publishedMessages: 0 };
    }
    if (result?.ok) {
      if (!result.skipped) {
        await notifyAdmin(client, cohort,
          `✅ **Outreach report recovered automatically for ${cohort.name}** after ${attempt} retr${attempt === 1 ? 'y' : 'ies'}. The complete verified report was posted once.`);
      }
      return;
    }
    if (Number(result?.publishedMessages || 0) > 0) {
      await notifyAdmin(client, cohort,
        `⚠️ **Outreach recovery stopped safely for ${cohort.name}.** Discord accepted part of the report before a later send failed, so the bot will not auto-repeat it and create duplicate public messages. Review the channel and rerun \`!outreachcheck\` only if needed.`);
      return;
    }
    if (attempt < OUTREACH_RETRY_DELAYS_MS.length) {
      scheduleOutreachRetry(client, cohort, attempt + 1);
      return;
    }
    await notifyAdmin(client, cohort,
      `❌ **Outreach automatic recovery exhausted for ${cohort.name}.** No partial report was posted. Run \`!doctor\` and \`!checkperms\`, then \`!outreachcheck\`. Last error: ${String(result?.error?.message || result?.error || 'unknown error').slice(0, 220)}`);
  }, delay);
  timer.unref?.();
  outreachRetryTimers.set(key, timer);
  return true;
}

async function runScheduledOutreachCheck(client, cohort) {
  const result = await runOutreachCheck(client, cohort, false, { notifyFailure: false });
  if (result?.ok) return result;
  if (Number(result?.publishedMessages || 0) > 0) {
    await notifyAdmin(client, cohort,
      `⚠️ **Outreach report stopped after Discord accepted part of it for ${cohort.name}.** Automatic repetition is suppressed to prevent duplicate public messages. Review the outreach channel and rerun \`!outreachcheck\` only if needed. Error: ${String(result?.error?.message || result?.error || 'unknown error').slice(0, 180)}`);
    return result;
  }
  const queued = scheduleOutreachRetry(client, cohort, 1);
  await notifyAdmin(client, cohort,
    `⚠️ **Outreach report delayed for ${cohort.name}:** ${String(result?.error?.message || result?.error || 'temporary service error').slice(0, 240)}\nNo incomplete result was labelled complete and no public message was posted.${queued ? ' Automatic recovery is queued in **5 minutes**.' : ' A recovery is already queued.'}`);
  return result;
}

module.exports = function registerOutreach(client) {
  // ---------- daily check scheduling ----------
  for (const cohort of cohorts) {
    if (!cohort.channels.outreach) continue;
    scheduleAtSetting(cohort, 'outreach', 'outreachtime',
      () => runQuotaTask(`outreach:${cohort.guildId}`, () => runScheduledOutreachCheck(client, cohort)));
    console.log(`[outreach] ${cohort.name}: runtime-configurable daily check active`);
  }

  client.on('messageCreate', async (msg) => {
    if (msg.author.bot) return;
    const cohort = cohorts.find(c => c.guildId === msg.guildId);
    if (!cohort || !cohort.channels.outreach) return;

    const cmd = msg.content.trim().toLowerCase();
    const outreachChannelId = await resolveChannel(
      cohort, 'channel_outreach', cohort.channels.outreach);

    // ---------- live logging ----------
    if (msg.channelId === outreachChannelId && !cmd.startsWith('!')) {
      try {
        let roster = await getRoster(cohort);
        let s = roster.find(r => r.discordId === msg.author.id);
        if (!s && !cohort.supervisorIds.includes(msg.author.id)) {
          await syncMembers(client, cohort);
          roster = await getRoster(cohort, true);
          s = roster.find(r => r.discordId === msg.author.id);
        }
        if (!s || isExcluded(cohort, s)) return; // non-students / supervisors / hired
        await post(cohort, {
          action: 'logOutreach',
          email: s.email,
          date: dhakaDate(msg.createdTimestamp, cohort.timezone),
          guildId: cohort.guildId,
          messageId: msg.id,
          messageUrl: msg.url || '',
        });
        await msg.react('✅').catch(() => {});
      } catch (err) {
        console.error('[outreach] log failed:', err.message);
        await notifyAdmin(
          client,
          cohort,
          `❌ **Outreach event was not saved:** ${msg.url || `message ${msg.id}`} · member ID \`${msg.author.id}\` · ${String(err.message).slice(0, 250)}`,
        );
      }
      return;
    }

    // ---------- supervisor commands ----------
    const backfillCommand = parseHistoryCommand(cmd, '!backfilloutreach');
    if (!backfillCommand && cmd !== '!outreachcheck') return;
    if (!cohort.supervisorIds.includes(msg.author.id)) return;

    if (backfillCommand) {
      if (backfillCommand.error) return msg.reply(backfillCommand.error);
      const window = historyWindow(backfillCommand.days, cohort.timezone);
      await msg.reply(`⏳ Reading outreach messages from the last **${historyWindowLabel(window)}**...`);
      try {
        const stats = await backfillHistory(client, cohort, { days: backfillCommand.days });
        await msg.reply(
          `✅ Backfill done for **${historyWindowLabel(stats.window)}**: **${stats.messages}** messages scanned, ` +
          `**${stats.students}** students written to the Sheet, ` +
          `**${stats.dailyEvents}** dated events reconciled, ` +
          `${stats.skipped} messages from non-students skipped.` +
          (stats.rosterRefreshed ? '' : '\n⚠️ The live roster refresh was temporarily unavailable, so the last durable roster was used. Rerun later for any brand-new unmatched member.')
        );
      } catch (err) {
        console.error('[outreach] backfill failed:', err);
        await msg.reply('❌ Backfill failed: ' + err.message);
      }
    }

    if (cmd === '!outreachcheck') {
      await msg.reply('🔎 Running outreach check...');
      await runOutreachCheck(client, cohort, true);
    }
  });
};

// ============================================================
//  Backfill: paginate only the requested recent calendar-day window.
// ============================================================
async function backfillHistory(client, cohort, options = {}) {
  const maxMessages = Math.min(10000, Math.max(1, Number(options.maxMessages) || 10000));
  const window = historyWindow(options.days, cohort.timezone, options.nowMs);
  const writeHistoricalSummary = options.writeHistoricalSummary === true;
  const write = options.post || post;
  const pace = options.sleep || sleep;
  const channelId = options.channel ? '' : await resolveChannel(cohort, 'channel_outreach', cohort.channels.outreach);
  const channel = options.channel || await client.channels.fetch(channelId);
  const rosterState = options.roster
    ? { roster: options.roster, refreshed: true, refreshWarning: '' }
    : options.rosterState || await rosterForBackfill(client, cohort);
  const roster = rosterState.roster;
  const byId = new Map(roster.map(s => [s.discordId, s]));

  const stats = {}; // email -> { first, last, count }
  const events = [];
  let before, messages = 0, skipped = 0, loops = 0, reachedBeforeWindow = false;

  while (loops < 100 && messages < maxMessages) { // safety cap: 10,000 messages
    const limit = Math.min(100, maxMessages - messages);
    const batch = await channel.messages.fetch({ limit, before });
    if (batch.size === 0) break;
    for (const m of batch.values()) {
      const position = messageWindowPosition(m, window);
      if (position < 0) { reachedBeforeWindow = true; continue; }
      if (position > 0) continue;
      messages++;
      if (m.author.bot) continue;
      const s = byId.get(m.author.id);
      if (!s || isExcluded(cohort, s)) { skipped++; continue; }
      const d = dhakaDate(m.createdTimestamp, cohort.timezone);
      const e = stats[s.email] || (stats[s.email] = { first: d, last: d, count: 0 });
      e.count++;
      if (d < e.first) e.first = d;
      if (d > e.last) e.last = d;
      events.push({
        email: s.email,
        date: d,
        messageId: m.id,
        messageUrl: m.url || '',
      });
    }
    before = batch.last().id;
    loops++;
    if (reachedBeforeWindow || batch.size < limit) break;
    await pace(400); // gentle on Discord's API
  }

  const entries = Object.entries(stats).map(([email, e]) =>
    ({ email, first: e.first, last: e.last, count: e.count }));

  // send in chunks of 30 to keep Apps Script happy
  if (writeHistoricalSummary) {
    for (let i = 0; i < entries.length; i += 30) {
      await write(cohort, { action: 'backfillOutreach', entries: entries.slice(i, i + 30) });
    }
  }
  let dailyEvents = 0;
  // Keep each locked Apps Script execution bounded. Large history chunks can
  // outlive the HTTP timeout, continue holding the Script Lock, and make the
  // client's retry collide with the original execution.
  for (let i = 0; i < events.length; i += OUTREACH_BACKFILL_BATCH_SIZE) {
    const data = await write(cohort, {
      action: 'backfillOutreachDaily',
      entries: events.slice(i, i + OUTREACH_BACKFILL_BATCH_SIZE),
      guildId: cohort.guildId,
    });
    dailyEvents += Number(data.reconciled ?? data.saved) || 0;
  }
  return { messages, students: entries.length, dailyEvents, skipped, rosterRefreshed: rosterState.refreshed, window };
}

// ============================================================
//  Daily check: ping never-posted + gone-quiet students
// ============================================================
async function runOutreachCheck(client, cohort, manual = false, options = {}) {
  let publishedMessages = 0;
  try {
    if (!manual && !(await isOn(cohort, 'outreach'))) { console.log(`[outreach] ${cohort.name}: automation OFF`); return { ok: true, skipped: true, publishedMessages }; }
    if (!manual && !(await isScheduledToday(cohort, 'outreach'))) { console.log(`[outreach] ${cohort.name}: not scheduled today`); return { ok: true, skipped: true, publishedMessages }; }
    const coverage = identityCoverage(await syncMembers(client, cohort, { force: true }));
    if (!coverage.ready) {
      const names = coverage.unmatched.slice(0, 20)
        .map(item => String(item.displayName || item.username || item.discordId || 'unknown member'));
      await notifyAdmin(client, cohort,
        `⚠️ **Outreach data unavailable for ${coverage.pendingCount} current member(s).** ` +
        `The verified roster will still be reported; unresolved members are skipped, never guessed: ${names.join(', ')}`);
    }
    const staleDays = await getNumber(cohort, 'outreachstale');
    const dailyTarget = await getNumber(cohort, 'outreachdaily');
    const [status, performance, roster] = await Promise.all([
      get(cohort, { action: 'outreachstatus', staleDays }),
      get(cohort, { action: 'performance', days: 1 }),
      getRoster(cohort),
    ]);

    const channel = await client.channels.fetch(await resolveChannel(cohort, 'channel_outreach', cohort.channels.outreach));
    const active = roster.filter(student => !isExcluded(cohort, student));
    const emailKey = value => String(value || '').trim().toLowerCase();
    const counts = new Map((performance.students || []).map(student => [emailKey(student.email), Number(student.outreach) || 0]));
    const neverEmails = new Set((status.never || []).map(student => emailKey(student.email)));
    const staleByEmail = new Map((status.stale || []).map(student => [emailKey(student.email), student]));
    const belowTarget = active.map(student => ({
      ...student,
      todayCount: counts.get(emailKey(student.email)) || 0,
      never: neverEmails.has(emailKey(student.email)),
      stale: staleByEmail.get(emailKey(student.email)),
    })).filter(student => student.todayCount < dailyTarget)
      .sort((a, b) => a.todayCount - b.todayCount || String(a.name).localeCompare(String(b.name)));

    if (!belowTarget.length) {
      await channel.send(`🌟 **Outreach check:** every verified active student reached today's **${dailyTarget} outreach update** target. Excellent consistency!` +
        (coverage.ready ? '' : `\n⚠️ Data not found for **${coverage.pendingCount}** current Discord member(s); they were not evaluated.`));
      publishedMessages++;
      return { ok: true, publishedMessages };
    }

    const lines = [`@everyone\n📣 **Outreach follow-up check** — target: **${dailyTarget} outreach updates/day** (company names, prospect profiles, response updates):`];
    if (!coverage.ready) lines.push(`⚠️ Data not found for **${coverage.pendingCount}** current Discord member(s); they were skipped and not classified.`);
    for (const student of belowTarget) {
      let context = '';
      if (student.never) context = ' · no outreach has been recorded yet';
      else if (student.stale) context = ` · last update ${student.stale.daysSince} day(s) ago`;
      lines.push(`❗ ${mention(student)} — today **${student.todayCount}/${dailyTarget}**${context}. Please complete the remaining **${dailyTarget - student.todayCount}** update(s).`);
    }

    for (const chunk of chunkLines(lines, 1900)) {
      await channel.send({ content: chunk, allowedMentions: { parse: ['users', 'everyone'] } });
      publishedMessages++;
      await sleep(1200);
    }
    console.log(`[outreach] ${cohort.name}: check posted (${belowTarget.length} below target ${dailyTarget})`);
    return { ok: true, publishedMessages };
  } catch (err) {
    console.error(`[outreach] ${cohort.name} check failed:`, err.message);
    if (options.notifyFailure !== false) {
      await notifyAdmin(
        client,
        cohort,
        `❌ **Outreach report failed for ${cohort.name}:** ${String(err.message).slice(0, 300)}\n${publishedMessages ? 'Discord accepted part of the public report; automatic repetition is suppressed to prevent duplicates.' : 'No incomplete result was labelled as complete and no public report was posted; rerun after the service recovers.'}`,
      );
    }
    return { ok: false, error: err, publishedMessages };
  }
}

function chunkLines(lines, maxLen) {
  const chunks = [];
  let cur = '';
  for (const line of lines) {
    if (cur.length + line.length + 1 > maxLen) { chunks.push(cur); cur = ''; }
    cur += (cur ? '\n' : '') + line;
  }
  if (cur) chunks.push(cur);
  return chunks;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

module.exports.backfillHistory = backfillHistory;
module.exports.runOutreachCheck = runOutreachCheck;
module.exports.runScheduledOutreachCheck = runScheduledOutreachCheck;
module.exports.outreachRetryDelay = outreachRetryDelay;
module.exports.OUTREACH_RETRY_DELAYS_MS = OUTREACH_RETRY_DELAYS_MS;
module.exports.OUTREACH_BACKFILL_BATCH_SIZE = OUTREACH_BACKFILL_BATCH_SIZE;
