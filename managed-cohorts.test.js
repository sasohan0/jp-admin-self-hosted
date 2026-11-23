const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_COHORTS,
  buildManagedCohorts,
  loadManagedCohortsWithRetry,
  normalizeManagedEntries,
  normalizeRegistryDocument,
  serializeCohort,
  stateKey,
  validateAppsScriptUrl,
} = require('./managed-cohorts');

function entry(index = 1) {
  return {
    registryKey: `cohort_${index}`,
    name: `Cohort ${index}`,
    guildId: `${index}`.repeat(18),
    supervisorIds: ['111111111111111111'],
    appsScriptUrl: `https://script.google.com/macros/s/cohort-${index}/exec`,
    apiKey: `private-${index}`,
    timezone: 'Asia/Dhaka',
    channels: {},
    formOpenReminder: '0 21 * * *',
    formCloseReminder: '15 22 * * *',
    outreachCheckCron: '0 20 * * *',
    jobsCheckCron: '30 22 * * *',
    workshopMeetUrl: 'https://meet.google.com/rvp-cihj-txb',
    workshopGptUrl: 'https://chatgpt.com/g/g-6a001f14177c8191a786e3037582ad33-speak-more',
  };
}

test('managed cohort registry builds normal runtime defaults', () => {
  const [cohort] = buildManagedCohorts([entry()]);
  assert.equal(cohort.name, 'Cohort 1');
  assert.equal(cohort.jobs.dailyTarget, 15);
  assert.equal(cohort.questions.weeklyReportCron, '0 18 * * 4');
  assert.deepEqual(serializeCohort(cohort), entry());
});

test('managed cohort registry preserves bootstrap schedule and workshop overrides', () => {
  const custom = {
    ...entry(),
    formOpenReminder: '5 20 * * *',
    formCloseReminder: '5 22 * * *',
    outreachCheckCron: '30 19 * * *',
    jobsCheckCron: '30 23 * * *',
    workshopMeetUrl: 'https://meet.google.com/example',
    workshopGptUrl: 'https://chatgpt.com/g/example',
  };
  assert.deepEqual(serializeCohort(buildManagedCohorts([custom])[0]), custom);
});

test('managed cohort registry migrates historical nightly defaults to 10:30 PM', () => {
  const oldDefault = { ...entry(), jobsCheckCron: '59 23 * * *' };
  const priorDefault = { ...entry(), jobsCheckCron: '0 23 * * *' };
  const custom = { ...entry(), jobsCheckCron: '30 23 * * *' };
  assert.equal(buildManagedCohorts([oldDefault])[0].jobs.checkCron, '30 22 * * *');
  assert.equal(buildManagedCohorts([priorDefault])[0].jobs.checkCron, '30 22 * * *');
  assert.equal(buildManagedCohorts([custom])[0].jobs.checkCron, '30 23 * * *');
});

test('managed cohort registry validates deployed Apps Script URLs', () => {
  assert.equal(
    validateAppsScriptUrl('https://script.google.com/macros/s/example/exec?unused=1#x', 'test'),
    'https://script.google.com/macros/s/example/exec',
  );
  assert.throws(
    () => validateAppsScriptUrl('https://example.com/macros/s/example/exec', 'test'),
    /Google Apps Script/,
  );
  assert.throws(
    () => validateAppsScriptUrl('https://script.google.com/macros/s/example/dev', 'test'),
    /\/exec URL/,
  );
});

test('managed cohort registry rejects duplicates and more than three cohorts', () => {
  assert.equal(MAX_COHORTS, 3);
  assert.throws(
    () => normalizeManagedEntries([entry(1), { ...entry(2), guildId: entry(1).guildId }]),
    /Duplicate managed Discord server ID/,
  );
  assert.throws(
    () => normalizeManagedEntries([entry(1), entry(2), entry(3), entry(4)]),
    /at most 3 cohorts/,
  );
});

test('managed cohort registry requires valid supervisors and never silently truncates secrets', () => {
  assert.throws(
    () => normalizeManagedEntries([{ ...entry(), supervisorIds: ['not-an-id'] }]),
    /Discord user IDs/,
  );
  assert.throws(
    () => normalizeManagedEntries([{ ...entry(), apiKey: 'x'.repeat(1001) }]),
    /1000 characters or fewer/,
  );
});

test('managed registry state key is namespaced to the control guild', () => {
  assert.equal(
    stateKey({ guildId: '123456789012345678' }),
    'managed_cohort_registry_v1_123456789012345678',
  );
});

test('legacy registries keep their original control while version 2 allows a protected replacement', () => {
  assert.equal(normalizeRegistryDocument([entry(1), entry(2)], 'cohort_1').controlKey, 'cohort_1');
  const transferred = normalizeRegistryDocument({ version: 2, controlKey: 'cohort_2', cohorts: [entry(1), entry(2)] });
  assert.equal(transferred.controlKey, 'cohort_2');
  const retired = normalizeRegistryDocument({ ...transferred, cohorts: [entry(2)] });
  assert.equal(retired.cohorts.length, 1);
  assert.equal(retired.controlKey, 'cohort_2');
  assert.throws(() => normalizeRegistryDocument({ ...retired, cohorts: [entry(1)] }), /protected control/);
  assert.throws(() => normalizeRegistryDocument({ ...retired, controlKey: '' }), /protected control/);
  assert.throws(() => normalizeRegistryDocument({ ...retired, version: 3 }), /invalid/);
  assert.throws(() => normalizeRegistryDocument([entry(2)], 'cohort_1'), /protected control/);
});

test('restart after control transfer/retirement retains the original registry and schedule backend', () => {
  const { spawnSync } = require('node:child_process');
  const env = { ...process.env, COHORT_CONTROL_KEY: 'cohort_1',
    COHORT_REGISTRY_JSON: JSON.stringify([entry(1), entry(2)].map(item => ({ key: item.registryKey, name: item.name, guildId: item.guildId, supervisorIds: item.supervisorIds, apiUrlEnv: item.registryKey + '_URL', apiKeyEnv: item.registryKey + '_KEY' }))),
    cohort_1_URL: entry(1).appsScriptUrl, cohort_1_KEY: entry(1).apiKey,
    cohort_2_URL: entry(2).appsScriptUrl, cohort_2_KEY: entry(2).apiKey,
  };
  for (const key of ['COHORT_NAME', 'COHORT_GUILD_ID', 'COHORT_API_URL', 'COHORT_API_KEY', 'COHORT_SUPERVISOR_IDS', 'JP_INSTALLER_MODE']) delete env[key];
  const result = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const entries = ${JSON.stringify([entry(1), entry(2)])};
    let durable = JSON.stringify(entries);
    const writes = [];
    global.fetch = async (url, init) => {
      assert.match(String(url), /cohort-1\\/exec/);
      if (init.method === 'POST') { const body = JSON.parse(init.body); writes.push(body); if (body.action === 'setState') durable = body.v; return new Response(JSON.stringify({ saved: true, schedule: body.schedule })); }
      const action = new URL(url).searchParams.get('action');
      return new Response(JSON.stringify(action === 'getstate' ? { value: durable } : { schedule: {} }));
    };
    (async () => {
      let managed = require('./managed-cohorts');
      const config = require('./config');
      await managed.loadManagedCohorts();
      assert.equal(managed.controlCohort().registryKey, 'cohort_1');
      await managed.saveCurrentCohorts(config.cohorts.map(managed.serializeCohort), { controlKey: 'cohort_2' });
      assert.equal(JSON.parse(durable).controlKey, 'cohort_2');
      await assert.rejects(managed.saveCurrentCohorts(config.cohorts.map(managed.serializeCohort)), /already saved/);
      delete require.cache[require.resolve('./managed-cohorts')];
      managed = require('./managed-cohorts');
      await managed.loadManagedCohorts();
      assert.equal(managed.controlCohort().registryKey, 'cohort_2');
      assert.equal(managed.registryBackend().registryKey, 'cohort_1');
      const active = config.cohorts.filter(c => c.registryKey === 'cohort_2').map(managed.serializeCohort);
      await managed.saveCurrentCohorts(active);
      await assert.rejects(managed.saveCurrentCohorts(active), /already saved/);
      await managed.loadManagedCohorts();
      assert.equal(config.cohorts.length, 1);
      assert.equal(managed.controlCohort().registryKey, 'cohort_2');
      assert.equal(managed.registryBackend().registryKey, 'cohort_1');
      const backend = require('./backend-control');
      await backend.readBackendSchedule();
      await backend.writeBackendSchedule({});
      assert.equal(writes.filter(b => b.action === 'setState').length, 2);
      assert.equal(writes.filter(b => b.action === 'setRenderUptimeSchedule').length, 1);
      durable = 'corrupt';
      await assert.rejects(managed.loadManagedCohorts(), /invalid JSON/);
      assert.equal(config.cohorts.length, 1);
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `], { cwd: __dirname, env, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('managed registry startup retries transient reads without using stale configuration', async () => {
  let calls = 0;
  const waits = [];
  const retries = [];
  const result = await loadManagedCohortsWithRetry({
    load: async () => {
      calls++;
      if (calls < 3) {
        const error = new Error('temporary timeout');
        error.transient = true;
        throw error;
      }
      return { enabled: true, source: 'stored', count: 1 };
    },
    wait: async delay => waits.push(delay),
    retryDelayMs: 25,
    onRetry: (error, state) => retries.push({ message: error.message, ...state }),
  });

  assert.deepEqual(result, { enabled: true, source: 'stored', count: 1 });
  assert.equal(calls, 3);
  assert.deepEqual(waits, [25, 25]);
  assert.deepEqual(retries.map(item => item.attempt), [1, 2]);
});

test('managed registry startup does not retry invalid durable state', async () => {
  let waited = false;
  await assert.rejects(
    loadManagedCohortsWithRetry({
      load: async () => { throw new Error('Managed registry state is invalid JSON'); },
      wait: async () => { waited = true; },
      maxAttempts: 3,
    }),
    /invalid JSON/,
  );
  assert.equal(waited, false);
});
