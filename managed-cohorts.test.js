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

test('control handoff preserves the registry and schedule after the original backend is archived', () => {
  const { spawnSync } = require('node:child_process');
  const entries = [entry(1), entry(2)];
  const bootstrap = entries.map(item => ({
    key: item.registryKey, name: item.name, guildId: item.guildId,
    supervisorIds: item.supervisorIds, apiUrlEnv: item.registryKey + '_URL',
    apiKeyEnv: item.registryKey + '_KEY',
  }));
  const env = { ...process.env, COHORT_CONTROL_KEY: 'cohort_1',
    COHORT_REGISTRY_JSON: JSON.stringify(bootstrap),
    cohort_1_URL: entries[0].appsScriptUrl, cohort_1_KEY: entries[0].apiKey,
    cohort_2_URL: entries[1].appsScriptUrl, cohort_2_KEY: entries[1].apiKey,
  };
  for (const key of ['COHORT_NAME', 'COHORT_GUILD_ID', 'COHORT_API_URL', 'COHORT_API_KEY',
    'COHORT_SUPERVISOR_IDS', 'JP_INSTALLER_MODE', 'COHORT_REGISTRY_INITIALIZE']) delete env[key];

  async function scenario(entries, bootstrap) {
    const assert = require('node:assert/strict');
    const durable = { 1: '', 2: '' };
    const schedules = { 1: require('./backend-schedule').normalizeSchedule({ overrides: { '2026-12-05': 'always' } }) };
    const writes = [];
    let oldArchived = false;
    let installMonitor = false;
    global.fetch = async (url, init) => {
      const requested = new URL(url);
      const host = requested.pathname.split('/').at(-2).split('-').at(-1);
      assert.ok(!oldArchived || host === '2', 'attempted to read archived backend');
      if (init.method === 'POST') {
        const body = JSON.parse(init.body);
        assert.equal(body.key, 'private-' + host);
        if (body.action === 'setRenderUptimeSchedule' && !installMonitor) return Response.json({ error: 'monitor missing' });
        writes.push({ host, action: body.action });
        if (body.action === 'setState') durable[host] = body.v;
        if (body.action === 'setRenderUptimeSchedule') schedules[host] = body.schedule;
        return Response.json({ ok: true, schedule: body.schedule, triggerCount: 1 });
      }
      assert.equal(requested.searchParams.get('key'), 'private-' + host);
      const action = requested.searchParams.get('action');
      if (action === 'getstate') {
        assert.equal(requested.searchParams.get('k'), 'managed_cohort_registry_v1_' + host.repeat(18));
        return Response.json(durable[host] === null ? { ok: true } : { value: durable[host] });
      }
      return Response.json({ schedule: schedules[host] });
    };
    function reload() {
      for (const file of ['./managed-cohorts', './config', './backend-control']) delete require.cache[require.resolve(file)];
      return require('./managed-cohorts');
    }
    let managed = reload();
    const config = require('./config');
    await assert.rejects(managed.loadManagedCohorts(), /state is missing/);
    assert.equal(writes.length, 0);
    process.env.COHORT_REGISTRY_INITIALIZE = 'true';
    assert.equal((await managed.loadManagedCohorts()).source, 'seeded');
    assert.equal(JSON.parse(durable[1]).cohorts.length, 2);
    delete process.env.COHORT_REGISTRY_INITIALIZE;
    durable[1] = JSON.stringify(entries);
    assert.equal((await managed.loadManagedCohorts()).source, 'stored');
    const replacementOnly = config.cohorts.filter(c => c.registryKey === 'cohort_2').map(managed.serializeCohort);
    await assert.rejects(managed.saveCurrentCohorts(replacementOnly), /Move the registry/);
    await assert.rejects(managed.prepareRegistryHandoff('cohort_2', 'cohort_1'), /monitor missing/);
    assert.equal(managed.registryHandoffTarget(), '');
    assert.equal(durable[2], '');
    durable[2] = JSON.stringify({ version: 2, controlKey: 'cohort_2', cohorts: [entries[1]] });
    await assert.rejects(managed.prepareRegistryHandoff('cohort_2', 'cohort_1'), /different managed registry/);
    durable[2] = '';
    installMonitor = true;
    await managed.prepareRegistryHandoff('cohort_2', 'cohort_1');
    assert.equal(JSON.parse(durable[1]).handoff, 'cohort_2');
    assert.equal(JSON.parse(durable[2]).controlKey, 'cohort_2');
    assert.deepEqual(schedules[2], schedules[1]);
    await managed.prepareRegistryHandoff('cohort_2', 'cohort_1');
    assert.equal(writes.filter(b => b.action === 'setState' && b.host === '2').length, 1);
    await assert.rejects(managed.saveCurrentCohorts(replacementOnly), /staged/);
    await assert.rejects(require('./backend-control').writeBackendSchedule({}), /staged/);
    await assert.rejects(reload().loadManagedCohorts(), /prepared backend/);
    process.env.COHORT_CONTROL_KEY = 'cohort_2';
    process.env.COHORT_REGISTRY_JSON = JSON.stringify([bootstrap[1]]);
    managed = reload();
    assert.equal((await managed.loadManagedCohorts()).source, 'stored');
    assert.equal(managed.registryBackend().registryKey, 'cohort_2');
    await managed.saveCurrentCohorts(replacementOnly);
    await assert.rejects(managed.saveCurrentCohorts(replacementOnly), /already saved/);
    oldArchived = true;
    managed = reload();
    await managed.loadManagedCohorts();
    assert.equal(require('./config').cohorts.length, 1);
    assert.equal(managed.controlCohort().registryKey, 'cohort_2');
    assert.deepEqual(await require('./backend-control').readBackendSchedule(), schedules[2]);
    durable[2] = 'corrupt';
    await assert.rejects(managed.loadManagedCohorts(), /invalid JSON/);
    durable[2] = '';
    await assert.rejects(managed.loadManagedCohorts(), /state is missing/);
    durable[2] = null;
    await assert.rejects(managed.loadManagedCohorts(), /unexpected response/);
    assert.equal(writes.filter(b => b.action === 'setState').length, 4);
  }
  const code = '(' + scenario.toString() + ')(' + JSON.stringify(entries) + ',' +
    JSON.stringify(bootstrap) + ').catch(error => {console.error(error); process.exitCode = 1})';
  const result = spawnSync(process.execPath, ['-e', code], { cwd: __dirname, env, encoding: 'utf8', timeout: 10000 });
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
