// Durable cohort registry stored in the configured control cohort's Apps Script
// state. Environment values anchor shared storage; failed reads never load
// stale bootstrap membership.
const { cohortDefaults, cohorts, mode, registryAnchor } = require('./config');
const { appsScriptGet, appsScriptPost } = require('./apps-script-api');
const { normalizeSchedule } = require('./backend-schedule');
const { isDeepStrictEqual } = require('node:util');

const STATE_KEY_PREFIX = 'managed_cohort_registry_v1';
const MAX_COHORTS = 3;
const MAX_STATE_BYTES = 8500;
const REQUEST_TIMEOUT_MS = 15000;
const STARTUP_RETRY_DELAY_MS = 30000;
// The environment pins storage for this process. Control transfer prepares
// another active backend before the operator changes that environment.
const bootstrapBackend = registryAnchor && { ...registryAnchor };
let activeControlKey = '';
let pendingHandoff = '';
let restartPending = false;
let mutationChain = Promise.resolve();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function cleanText(value, max) {
  return String(value || '').trim().slice(0, max);
}

function requiredText(value, max, label) {
  const text = String(value || '').trim();
  if (!text) throw new Error(`${label} is required`);
  if (text.length > max) throw new Error(`${label} must be ${max} characters or fewer`);
  return text;
}

function normalizeSupervisorIds(value) {
  const values = Array.isArray(value)
    ? value
    : String(value || '').split(',');
  return [...new Set(values.map(String).map(item => item.trim()).filter(Boolean))];
}

function normalizeChannels(value, label) {
  if (value === undefined || value === null || value === '') return {};
  if (!value || Array.isArray(value) || typeof value !== 'object') {
    throw new Error(`${label}.channels must be an object`);
  }
  const channels = {};
  for (const [key, id] of Object.entries(value)) {
    if (!/^\d{15,20}$/.test(String(id))) continue;
    channels[cleanText(key, 50)] = String(id);
  }
  return channels;
}

function validateAppsScriptUrl(value, label) {
  let url;
  try { url = new URL(String(value || '').trim()); }
  catch { throw new Error(`${label}.appsScriptUrl must be a valid URL`); }
  if (url.protocol !== 'https:' || url.hostname !== 'script.google.com' || !/\/macros\/s\/[^/]+\/exec$/.test(url.pathname)) {
    throw new Error(`${label}.appsScriptUrl must be a deployed Google Apps Script /exec URL`);
  }
  url.search = '';
  url.hash = '';
  return url.toString();
}

function normalizeManagedEntries(entries) {
  if (!Array.isArray(entries)) throw new Error('Managed cohort registry must be an array');
  if (!entries.length) throw new Error('Managed cohort registry cannot be empty');
  if (entries.length > MAX_COHORTS) throw new Error(`Managed cohort registry supports at most ${MAX_COHORTS} cohorts`);

  const keys = new Set();
  const names = new Set();
  const guildIds = new Set();
  return entries.map((entry, index) => {
    const label = `managed registry[${index}]`;
    if (!entry || Array.isArray(entry) || typeof entry !== 'object') throw new Error(`${label} must be an object`);
    const registryKey = requiredText(entry.registryKey || entry.key, 32, `${label}.key`).toLowerCase();
    const name = requiredText(entry.name, 80, `${label}.name`);
    const guildId = requiredText(entry.guildId, 20, `${label}.guildId`);
    const supervisorIds = normalizeSupervisorIds(entry.supervisorIds);
    const apiKey = requiredText(entry.apiKey, 1000, `${label}.apiKey`);

    if (!/^[a-z0-9_]+$/.test(registryKey)) throw new Error(`${label}.key is invalid`);
    if (!/^\d{15,20}$/.test(guildId)) throw new Error(`${label}.guildId must be a Discord server ID`);
    if (!supervisorIds.length || !supervisorIds.every(id => /^\d{15,20}$/.test(id))) {
      throw new Error(`${label}.supervisorIds must contain Discord user IDs`);
    }
    if (keys.has(registryKey)) throw new Error(`Duplicate managed cohort key: ${registryKey}`);
    if (names.has(name.toLowerCase())) throw new Error(`Duplicate managed cohort name: ${name}`);
    if (guildIds.has(guildId)) throw new Error(`Duplicate managed Discord server ID: ${guildId}`);
    keys.add(registryKey);
    names.add(name.toLowerCase());
    guildIds.add(guildId);

    return {
      registryKey,
      name,
      guildId,
      supervisorIds,
      appsScriptUrl: validateAppsScriptUrl(entry.appsScriptUrl, label),
      apiKey,
      timezone: cleanText(entry.timezone, 80) || 'Asia/Dhaka',
      channels: normalizeChannels(entry.channels, label),
      formOpenReminder: cleanText(entry.formOpenReminder, 100),
      formCloseReminder: cleanText(entry.formCloseReminder, 100),
      outreachCheckCron: cleanText(entry.outreachCheckCron, 100),
      jobsCheckCron: cleanText(entry.jobsCheckCron, 100),
      workshopMeetUrl: cleanText(entry.workshopMeetUrl, 1000),
      workshopGptUrl: cleanText(entry.workshopGptUrl, 1000),
    };
  });
}

function buildManagedCohorts(entries) {
  return normalizeManagedEntries(entries).map(entry => cohortDefaults(entry));
}

function serializeCohort(cohort) {
  return {
    registryKey: cohort.registryKey,
    name: cohort.name,
    guildId: cohort.guildId,
    supervisorIds: [...cohort.supervisorIds],
    appsScriptUrl: cohort.appsScriptUrl,
    apiKey: cohort.apiKey,
    timezone: cohort.timezone,
    channels: { ...(cohort.channels || {}) },
    formOpenReminder: cohort.formOpenReminder,
    formCloseReminder: cohort.formCloseReminder,
    outreachCheckCron: cohort.outreachCheckCron,
    jobsCheckCron: cohort.jobs?.checkCron,
    workshopMeetUrl: cohort.workshopSessions?.meetUrl,
    workshopGptUrl: cohort.workshopSessions?.speakMoreUrl,
  };
}

function controlKey() {
  return activeControlKey || cleanText(process.env.COHORT_CONTROL_KEY, 32).toLowerCase();
}

function registryBackend() {
  const key = cleanText(process.env.COHORT_CONTROL_KEY, 32).toLowerCase();
  if (!key) return null;
  if (mode !== 'multi') throw new Error('COHORT_CONTROL_KEY requires COHORT_REGISTRY_JSON mode. Remove it for an intentionally isolated deployment.');
  if (!bootstrapBackend) {
    throw new Error('COHORT_CONTROL_KEY is missing from COHORT_REGISTRY_JSON. Restore the original registry backend entry (enabled:false if retired).');
  }
  return bootstrapBackend;
}

function controlCohort() {
  const key = controlKey();
  if (!key) return null;
  const cohort = cohorts.find(item => item.registryKey === key);
  if (!cohort) throw new Error('The protected control cohort is missing from the active registry');
  return cohort;
}

function stateKey(control) {
  return `${STATE_KEY_PREFIX}_${control.guildId}`;
}

async function readManagedState(control) {
  const data = await appsScriptGet(control, {
    action: 'getstate',
    k: stateKey(control),
  }, {
    label: 'Managed registry read',
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (typeof data.value !== 'string') {
    const error = new Error('Managed registry read returned an unexpected response. Check the original Apps Script /exec deployment.');
    error.transient = true;
    throw error;
  }
  return data.value;
}

function normalizeRegistryDocument(value, bootstrapKey) {
  const legacy = Array.isArray(value);
  if (!legacy && (!value || value.version !== 2 || !Array.isArray(value.cohorts))) {
    throw new Error('Managed registry document is invalid; Discord login stopped');
  }
  const entries = normalizeManagedEntries(legacy ? value : value.cohorts);
  const controlKey = String(legacy ? bootstrapKey : value.controlKey || '').trim().toLowerCase();
  if (!entries.some(entry => entry.registryKey === controlKey)) {
    throw new Error('Managed registry must retain its protected control cohort; transfer control before retirement');
  }
  const document = { version: 2, controlKey, cohorts: entries };
  if (!legacy && value.handoff !== undefined) {
    if (value.handoff === bootstrapKey || !entries.some(entry => entry.registryKey === value.handoff)) {
      throw new Error('Managed registry transfer target is invalid');
    }
    document.handoff = value.handoff;
  }
  return document;
}

function verifyAnchorIdentity(document, control) {
  const anchor = document.cohorts.find(entry => entry.registryKey === control.registryKey);
  if (anchor && anchor.guildId !== control.guildId) {
    throw new Error('Managed registry backend key is already reserved for the original bootstrap guild');
  }
}

function parseManagedState(raw, control) {
  let value;
  try { value = JSON.parse(raw); }
  catch { throw new Error('Managed registry state is invalid JSON; Discord login stopped to avoid stale cohort routing'); }
  const document = normalizeRegistryDocument(value, control.registryKey);
  verifyAnchorIdentity(document, control);
  return document;
}

async function writeRegistryDocument(control, document) {
  verifyAnchorIdentity(document, control);
  const value = JSON.stringify(document);
  if (Buffer.byteLength(value, 'utf8') > MAX_STATE_BYTES) {
    throw new Error('Managed cohort registry is too large to save');
  }
  const result = await appsScriptPost(control, {
    action: 'setState',
    k: stateKey(control),
    v: value,
  }, {
    idempotent: true,
    label: 'Managed registry write',
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (result.ok !== true) throw new Error('Apps Script did not confirm the managed registry write; verify the saved registry before retrying');
  return document;
}

function writeManagedState(control, entries, nextControlKey = controlKey()) {
  return writeRegistryDocument(control, normalizeRegistryDocument({ version: 2, controlKey: nextControlKey, cohorts: entries }, control.registryKey));
}

async function loadManagedCohorts() {
  const control = registryBackend();
  if (!control) return { enabled: false, source: 'environment', count: cohorts.length };
  let raw = await readManagedState(control);
  let source = 'stored';
  if (raw === '') {
    const allowInitialize = process.env.COHORT_REGISTRY_INITIALIZE === 'true';
    if (!allowInitialize || !cohorts.some(cohort => cohort.registryKey === control.registryKey)) {
      const error = new Error('Managed registry state is missing. Check the original Apps Script deployment and restore the saved registry. Initialize only a new registry with an enabled control cohort.');
      error.transient = true;
      throw error;
    }
    const seed = await writeManagedState(control, cohorts.map(serializeCohort), control.registryKey);
    raw = await readManagedState(control);
    if (raw !== JSON.stringify(seed)) {
      const error = new Error('Managed registry initialization could not be verified; waiting for the saved registry');
      error.transient = true;
      throw error;
    }
    source = 'seeded';
  }

  const document = parseManagedState(raw, control);
  if (document.handoff) {
    throw new Error(`Registry transfer to ${document.handoff} is staged. Set Render COHORT_CONTROL_KEY to the prepared backend before restarting Discord.`);
  }
  const managed = buildManagedCohorts(document.cohorts);
  const managedAnchor = managed.find(item => item.registryKey === control.registryKey);

  // The control backend stays anchored to Render bootstrap credentials so an
  // accidental modal edit cannot lock the bot out of its registry.
  if (managedAnchor) {
    managedAnchor.appsScriptUrl = control.appsScriptUrl;
    managedAnchor.apiKey = control.apiKey;
  }
  activeControlKey = document.controlKey;
  pendingHandoff = '';
  cohorts.splice(0, cohorts.length, ...managed);
  return { enabled: true, source, count: managed.length };
}

async function loadManagedCohortsWithRetry(options = {}) {
  const load = options.load || loadManagedCohorts;
  const wait = options.wait || sleep;
  const retryDelayMs = Math.max(0, Number(options.retryDelayMs ?? STARTUP_RETRY_DELAY_MS));
  const maxAttempts = options.maxAttempts === undefined
    ? Infinity
    : Math.max(1, Number(options.maxAttempts));
  const onRetry = typeof options.onRetry === 'function' ? options.onRetry : () => {};
  let attempt = 0;

  while (attempt < maxAttempts) {
    attempt++;
    try {
      return await load();
    } catch (error) {
      if (error?.transient !== true || attempt >= maxAttempts) throw error;
      onRetry(error, { attempt, retryDelayMs });
      await wait(retryDelayMs);
    }
  }

  throw new Error('Managed cohort registry retry loop ended unexpectedly');
}

function runRegistryMutation(work) {
  const task = mutationChain.catch(() => {}).then(work);
  mutationChain = task;
  return task;
}

function assertRegistryChangesAllowed() {
  if (pendingHandoff) throw new Error(`Control transfer to ${pendingHandoff} is staged. Finish the Render cutover before changing the registry or backend schedule.`);
}

function registryHandoffTarget() {
  return pendingHandoff;
}

async function readTransferSchedule(cohort) {
  const { schedule } = await appsScriptGet(cohort, { action: 'renderUptimeSchedule' }, {
    label: 'Control transfer schedule read', timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (!Array.isArray(schedule?.windows) || !schedule.timezone) {
    throw new Error('Apps Script did not return an operating schedule for the control transfer');
  }
  return normalizeSchedule(schedule);
}

function prepareRegistryHandoff(targetKey, expectedControlKey) {
  return runRegistryMutation(async () => {
    const source = registryBackend();
    const target = cohorts.find(cohort => cohort.registryKey === targetKey);
    if (!source || !target || expectedControlKey !== controlKey()) throw new Error('Control or membership changed. Open a new transfer preview.');
    if (restartPending) throw new Error('Wait for the saved cohort change to restart before preparing a transfer.');
    if (pendingHandoff && pendingHandoff !== targetKey) assertRegistryChangesAllowed();
    if (target.guildId === source.guildId || target.appsScriptUrl === source.appsScriptUrl) {
      throw new Error('The receiving cohort must have its own Apps Script deployment.');
    }

    const sourceDocument = parseManagedState(await readManagedState(source), source);
    if (sourceDocument.controlKey !== expectedControlKey ||
        !sourceDocument.cohorts.some(entry => entry.registryKey === targetKey && entry.guildId === target.guildId &&
          entry.appsScriptUrl === target.appsScriptUrl && entry.apiKey === target.apiKey)) {
      throw new Error('The saved control or target backend changed. Restart the bot and open a new transfer preview.');
    }
    if (sourceDocument.handoff && sourceDocument.handoff !== targetKey) {
      throw new Error('Another control transfer is already staged. Complete it in Render first.');
    }
    const entries = sourceDocument.cohorts.map(entry => entry.registryKey === source.registryKey
      ? { ...entry, appsScriptUrl: source.appsScriptUrl, apiKey: source.apiKey } : entry);
    const targetDocument = normalizeRegistryDocument({ version: 2, controlKey: targetKey, cohorts: entries }, targetKey);
    const targetRaw = await readManagedState(target);
    if (targetRaw && !isDeepStrictEqual(parseManagedState(targetRaw, target), targetDocument)) {
      throw new Error('The receiving Apps Script already holds a different managed registry. Resolve that registry before transferring control.');
    }

    const schedule = await readTransferSchedule(source);
    const installed = await appsScriptPost(target, { action: 'setRenderUptimeSchedule', schedule }, {
      idempotent: true, label: 'Control transfer wake monitor install', timeoutMs: 20000,
    });
    if (installed.ok !== true || installed.triggerCount !== 1 ||
        !isDeepStrictEqual(schedule, await readTransferSchedule(target))) {
      throw new Error('Could not verify the receiving cohort’s operating schedule and wake trigger');
    }
    if (!targetRaw) await writeRegistryDocument(target, targetDocument);
    if (!isDeepStrictEqual(parseManagedState(await readManagedState(target), target), targetDocument)) {
      throw new Error('Could not verify the receiving cohort’s saved registry');
    }

    // Keep the old runtime online, but block edits there until Render moves.
    // Set the in-process guard even if the first source write times out.
    pendingHandoff = targetKey;
    const staged = { ...sourceDocument, handoff: targetKey };
    if (!sourceDocument.handoff) await writeRegistryDocument(source, staged);
    if (!isDeepStrictEqual(parseManagedState(await readManagedState(source), source), staged)) {
      throw new Error('Could not verify the staged handoff on the current registry. Retry the transfer before editing Render.');
    }
  });
}

function saveCurrentCohorts(entries) {
  return runRegistryMutation(async () => {
    assertRegistryChangesAllowed();
    if (restartPending) throw new Error('A cohort change is already saved. Wait for the restart before making another change.');
    const control = registryBackend();
    if (!control) throw new Error('Managed cohorts are not enabled; set COHORT_CONTROL_KEY once in Render');
    if (cohorts.some(cohort => cohort.guildId === control.guildId) && !entries.some(entry => entry.guildId === control.guildId)) {
      throw new Error('Move the registry and restart Render on the replacement backend before retiring this cohort.');
    }
    const document = await writeManagedState(control, entries);
    restartPending = true;
    return buildManagedCohorts(document.cohorts);
  });
}

module.exports = {
  MAX_COHORTS,
  STATE_KEY_PREFIX,
  buildManagedCohorts,
  assertRegistryChangesAllowed,
  controlCohort,
  loadManagedCohorts,
  loadManagedCohortsWithRetry,
  normalizeManagedEntries,
  normalizeRegistryDocument,
  registryBackend,
  prepareRegistryHandoff,
  registryHandoffTarget,
  runRegistryMutation,
  saveCurrentCohorts,
  serializeCohort,
  stateKey,
  validateAppsScriptUrl,
};
