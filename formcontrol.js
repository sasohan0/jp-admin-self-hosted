// ============================================================
// formcontrol.js - !openform / !closeform [silent] / !formstatus
// Supervisor-only. Normal close posts attendance after 30 seconds;
// silent close changes only the Form state.
// ============================================================

const { findCohort } = require('./config');
const { postAttendance, markPosted } = require('./attendance');
const { scheduleAttendanceWarningAfterReport } = require('./activity-automation');
const { appsScriptGet } = require('./apps-script-api');

const closeMessageRepairs = new Map();
const CLOSE_MESSAGE_RETRY_DELAYS_MS = [15 * 1000, 2 * 60 * 1000, 10 * 60 * 1000];

async function callApi(cohort, action) {
  return appsScriptGet(cohort, { action }, { label: `Attendance form ${action}` });
}

function wait(ms) {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function repairClosedFormMessage(cohort, options = {}) {
  const delays = options.delays || CLOSE_MESSAGE_RETRY_DELAYS_MS;
  const pause = options.wait || wait;
  const request = options.call || (() => callApi(cohort, 'closeform'));
  let lastError = '';
  for (let attempt = 0; attempt < delays.length; attempt++) {
    await pause(delays[attempt]);
    try {
      const status = await request();
      if (!status.accepting && status.messageUpdated !== false && !status.warning) {
        return { repaired: true, attempts: attempt + 1 };
      }
      lastError = String(status.warning || (status.accepting
        ? 'form still reports open'
        : 'closed-screen message still not confirmed'));
    } catch (error) {
      lastError = String(error?.message || error);
    }
  }
  return { repaired: false, attempts: delays.length, error: lastError };
}

function queueClosedMessageRepair(cohort, channel) {
  const key = String(cohort.guildId || cohort.name || 'cohort');
  if (closeMessageRepairs.has(key)) return closeMessageRepairs.get(key);
  const task = repairClosedFormMessage(cohort).then(async result => {
    const content = result.repaired
      ? `✅ Google Form's optional closed-screen message repaired automatically after **${result.attempts}** retr${result.attempts === 1 ? 'y' : 'ies'}. The form remained closed throughout.`
      : `⚠️ The attendance form is safely **closed**, but Google still did not accept its optional closed-screen message after **${result.attempts}** repair attempts. Attendance and reporting are unaffected; the bot will try again on the next close.`;
    await channel?.send({ content, allowedMentions: { parse: [] } }).catch(() => {});
    return result;
  }).finally(() => closeMessageRepairs.delete(key));
  closeMessageRepairs.set(key, task);
  return task;
}

function parseFormCommand(content) {
  const parts = String(content || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (parts.length === 1 && ['!openform', '!formstatus'].includes(parts[0])) {
    return { command: parts[0].slice(1), silent: false };
  }
  if (parts[0] !== '!closeform' || parts.length > 2) return null;
  if (parts.length === 1) return { command: 'closeform', silent: false };
  if (['silent', '--silent'].includes(parts[1])) {
    return { command: 'closeform', silent: true };
  }
  return null;
}

module.exports = function registerFormControl(client) {
  client.on('messageCreate', async (msg) => {
    if (msg.author.bot) return;
    const parsed = parseFormCommand(msg.content);
    if (!parsed) return;

    // The command always resolves the cohort from the server where it was
    // issued; one cohort can never open or close another cohort's Form.
    const cohort = findCohort(msg.guildId);
    if (!cohort || !cohort.supervisorIds.includes(msg.author.id)) return;

    try {
      if (parsed.command === 'openform') {
        const status = await callApi(cohort, 'openform');
        await msg.reply(status.accepting
          ? '🟢 Attendance form is now **OPEN**.'
          : '⚠️ Tried to open, but the form reports closed — check Apps Script.');
        return;
      }

      if (parsed.command === 'closeform') {
        const status = await callApi(cohort, 'closeform');
        if (status.accepting) {
          await msg.reply('⚠️ Tried to close, but the form still reports open — check Apps Script.');
          return;
        }
        if (status.warning || status.messageUpdated === false) {
          queueClosedMessageRepair(cohort, msg.channel);
        }
        if (parsed.silent) {
          await msg.reply({
            content: '🔴 Form **CLOSED silently**. No attendance report was posted.' +
              (status.warning ? '\n🩹 Google closed-screen text repair is queued automatically; the form itself is already closed.' : ''),
            allowedMentions: { parse: [] },
          });
          return;
        }
        await msg.reply('🔴 Form **CLOSED**. Posting or updating today\'s attendance report in 30 seconds...' +
          (status.warning ? '\n🩹 Google closed-screen text repair is queued automatically; the form itself is already closed.' : ''));
        setTimeout(async () => {
          try {
            const report = await postAttendance(client, cohort);
            if (!report?.posted) return;
            markPosted(cohort);
            const warning = await scheduleAttendanceWarningAfterReport(
              client, cohort, report.date, 10 * 60 * 1000);
            const confirmation = {
              content: warning.duplicate
                ? `ℹ️ Attendance report ${report.updated ? 'updated' : 'posted'} for **${report.date}**; its warning/mail follow-up was already processed or queued.`
                : `⏱️ Attendance report ${report.updated ? 'updated' : 'posted'} for **${report.date}**. The consecutive-absence warning and enabled private BCC mail follow-up will run in **10 minutes**. ${warning.durable === false ? 'Google temporarily rejected the durable queue checkpoint, so the live process will continue and repair it automatically; idempotency prevents duplicate warnings or emails.' : 'The durable queue recovers it after a Render restart.'} Present and approved-leave marks break the streak.`,
              allowedMentions: { parse: [] },
            };
            await msg.channel.send(confirmation).catch(async error => {
              console.error(`[formcontrol] ${cohort.name} queue confirmation send failed:`, error.message);
              await msg.reply(confirmation).catch(replyError => {
                console.error(`[formcontrol] ${cohort.name} queue confirmation retry failed:`, replyError.message);
              });
            });
          } catch (error) {
            console.error(`[formcontrol] delayed attendance processing failed for ${cohort.name}:`, error.message);
            await msg.channel.send({
              content: `❌ Attendance posted, but its warning/mail follow-up could not be queued: ${String(error.message).slice(0, 250)}`,
              allowedMentions: { parse: [] },
            }).catch(() => {});
          }
        }, 30 * 1000);
        return;
      }

      const status = await callApi(cohort, 'formstatus');
      await msg.reply(`📋 Form is **${status.accepting ? 'OPEN 🟢' : 'CLOSED 🔴'}**`);
    } catch (err) {
      console.error('[formcontrol] failed:', err.message);
      await msg.reply({
        content: `❌ ${err.message.slice(0, 300)}`,
        allowedMentions: { parse: [] },
      });
    }
  });
};

module.exports.parseFormCommand = parseFormCommand;
module.exports.repairClosedFormMessage = repairClosedFormMessage;
module.exports.CLOSE_MESSAGE_RETRY_DELAYS_MS = CLOSE_MESSAGE_RETRY_DELAYS_MS;
