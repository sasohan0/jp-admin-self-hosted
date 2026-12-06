'use strict';

const { appsScriptGet } = require('./apps-script-api');

const PROFILE_REVIEW_MESSAGE = 'Your contact details need a private mentor review. Send your mentor your Discord username or ID so they can find your response. Keep your email and phone out of public channels.';

function needsProfileReview(error) {
  return error?.applicationCode === 'PROFILE_REVIEW' ||
    /email and phone do not match|already linked to (?:another Discord account|a different enrollment email)|identity needs private mentor verification|duplicate (?:identity )?rows/i.test(String(error?.message || ''));
}

function intakePauseMessage(status) {
  if (status === 'review') return PROFILE_REVIEW_MESSAGE;
  if (status === 'complete') return 'Your private contact profile is already saved. You can continue in Discord and accept the server rules.';
  if (status === 'pending') return 'Your intake is being processed. You can continue in Discord while it finishes. Contact your mentor privately if it is still pending after a few minutes.';
  if (status === 'followup') return 'Your intake answers are already saved. Ask your mentor privately to finish linking your profile. Share your Discord username or ID so they can find your response.';
  return '';
}

async function intakeJoinStatus(cohort, discordId) {
  if (!/^\d{15,22}$/.test(String(discordId))) return '';
  const { value } = await appsScriptGet(cohort, {
    action: 'getstate', k: `intake_join_v1_${cohort.guildId}_${discordId}`,
  }, { attempts: 1, timeoutMs: 8000, label: 'Intake status check' });
  if (!value) return '';
  const { state, at } = JSON.parse(value);
  if (state === 'pending' && Date.now() - Number(at) > 15 * 60 * 1000) return 'followup';
  return ['pending', 'review', 'complete'].includes(state) ? state : '';
}

module.exports = { intakeJoinStatus, intakePauseMessage, needsProfileReview, PROFILE_REVIEW_MESSAGE };
