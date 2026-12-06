// Runtime-editable daily scheduling. Each feature registers a one-minute tick,
// reads its guild-scoped time from settings, and fires at most once per local
// calendar day. This lets !time changes apply without restarting Render.
const cron = require('node-cron');
const { appsScriptGet, appsScriptPost } = require('./apps-script-api');

const fired = new Map();
const running = new Set();
const JOURNAL_PREFIX = 'schedule_run_v1_';
const RETRY_AFTER_MS = 5 * 60 * 1000;

function normalizeTime(value) {
  const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return '';
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return '';
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function localClock(timezone, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    time: `${values.hour}:${values.minute}`,
    dayOfMonth: Number(values.day),
  };
}

function clockMinutes(value) {
  const normalized = normalizeTime(value);
  if (!normalized) return NaN;
  const [hour, minute] = normalized.split(':').map(Number);
  return hour * 60 + minute;
}

function dueToken(cohort, taskKey, configuredTime, now = new Date(), options = {}) {
  const time = normalizeTime(configuredTime);
  if (!time) return '';
  const local = localClock(cohort.timezone, now);
  const graceMinutes = Math.max(0, Math.min(180, Number(options.graceMinutes || 0)));
  const elapsed = clockMinutes(local.time) - clockMinutes(time);
  if (elapsed < 0 || elapsed > graceMinutes) return '';
  return `${cohort.guildId}:${taskKey}:${local.date}:${time}`;
}

async function runIfDue(cohort, taskKey, configuredTime, handler, now = new Date(), options = {}) {
  const token = dueToken(cohort, taskKey, configuredTime, now, options);
  if (!token || fired.has(token)) return false;
  if (options.durable) return runRecorded(cohort, taskKey, token, handler, now, options);
  fired.set(token, Date.now());
  // Bound memory even for a long-lived process.
  if (fired.size > 500) {
    const oldest = [...fired.entries()].sort((a, b) => a[1] - b[1]).slice(0, 200);
    for (const [key] of oldest) fired.delete(key);
  }
  try {
    await handler();
    return true;
  } catch (error) {
    // A failed task may be retried manually, but never automatically duplicated
    // inside the same minute/day.
    throw error;
  }
}

function journalPrefix(cohort) {
  return `${JOURNAL_PREFIX}${cohort.guildId}_`;
}

function parseJournal(value) {
  if (!value) return null;
  const record = JSON.parse(value);
  if (!record || !['running', 'failed', 'done'].includes(record.status) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(record.date) || !Number.isFinite(record.at)) throw new Error('Invalid scheduled report checkpoint');
  return record;
}

async function runRecorded(cohort, taskKey, token, handler, now, options) {
  const date = localClock(cohort.timezone, now).date;
  const key = `${journalPrefix(cohort)}${taskKey}`;
  if (running.has(key)) return false;
  running.add(key);
  const load = options.journal?.load || (async () => (await appsScriptGet(cohort, {
    action: 'getstate', k: key,
  }, { label: 'Scheduled report checkpoint', attempts: 2 })).value);
  const save = options.journal?.save || (async value => {
    const result = await appsScriptPost(cohort, { action: 'setState', k: key, v: value }, {
      idempotent: true, label: 'Scheduled report checkpoint write', attempts: 2,
    });
    if (!result.ok) throw new Error('Scheduled report checkpoint was not confirmed');
  });
  try {
    const existing = parseJournal(await load());
    if (existing?.date === date) {
      if (existing.status === 'done' || !options.replaySafe) {
        fired.set(token, Date.now());
        return false;
      }
      if (now.getTime() - existing.at < RETRY_AFTER_MS) return false;
    }
    if (options.eligible && !(await options.eligible())) {
      fired.set(token, Date.now());
      return false;
    }
    await save(JSON.stringify({ date, status: 'running', at: now.getTime() }));
    try {
      await handler();
    } catch (error) {
      await save(JSON.stringify({ date, status: 'failed', at: now.getTime() })).catch(() => {});
      if (!options.replaySafe) fired.set(token, Date.now());
      throw error;
    }
    await save(JSON.stringify({ date, status: 'done', at: now.getTime() }));
    fired.set(token, Date.now());
    return true;
  } finally {
    running.delete(key);
    if (fired.size > 500) for (const old of [...fired.keys()].slice(0, 200)) fired.delete(old);
  }
}

async function getScheduledRunJournal(cohort) {
  const prefix = journalPrefix(cohort);
  const { states } = await appsScriptGet(cohort, { action: 'getstates', prefix }, { label: 'Scheduled report status' });
  return Object.entries(states || {}).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => {
    try { return { task: key.slice(prefix.length), ...parseJournal(value) }; }
    catch { return { task: key.slice(prefix.length), status: 'invalid' }; }
  });
}

function scheduleAtSetting(cohort, taskKey, settingKey, handler, options = {}) {
  cron.schedule('* * * * *', async () => {
    try {
      const { getSetting } = require('./settings');
      const time = await getSetting(cohort, settingKey);
      const now = new Date();
      if (!dueToken(cohort, taskKey, time, now, options)) return;
      const { getCalendarDay } = require('./work-calendar');
      if (!(await getCalendarDay(cohort, now)).working) return;
      await runIfDue(cohort, taskKey, time, handler, now, options);
    } catch (error) {
      console.error(`[schedule] ${cohort.name}/${taskKey} failed:`, error.message);
    }
  }, { timezone: cohort.timezone });
}

// Maintenance reconciliations must run on calendar days too: they repair
// already-posted Discord activity and do not publish student-facing reports.
function scheduleAtSettingEveryDay(cohort, taskKey, settingKey, handler, options = {}) {
  cron.schedule('* * * * *', async () => {
    try {
      const { getSetting } = require('./settings');
      const time = await getSetting(cohort, settingKey);
      const now = new Date();
      if (!dueToken(cohort, taskKey, time, now, options)) return;
      await runIfDue(cohort, taskKey, time, handler, now, options);
    } catch (error) {
      console.error(`[schedule] ${cohort.name}/${taskKey} failed:`, error.message);
    }
  }, { timezone: cohort.timezone });
}

function scheduleEveryMinute(cohort, taskKey, handler) {
  return cron.schedule('* * * * *', async () => {
    try {
      await handler();
    } catch (error) {
      console.error(`[schedule] ${cohort.name}/${taskKey} failed:`, error.message);
    }
  }, { timezone: cohort.timezone });
}

module.exports = {
  dueToken,
  getScheduledRunJournal,
  localClock,
  normalizeTime,
  runIfDue,
  scheduleAtSetting,
  scheduleAtSettingEveryDay,
  scheduleEveryMinute,
};
