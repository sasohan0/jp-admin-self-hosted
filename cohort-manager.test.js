const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applySupervisorChange,
  assertInstallerOwnerRetained,
  deriveRegistryKey,
  parseSupervisorCommand,
  parseCohortCommand,
  resolveCohortTarget,
  validateTransferPreview,
  parseSupervisorIds,
  supervisorListPayload,
  validateDeployHookUrl,
} = require('./cohort-manager');

test('cohort lifecycle commands require an explicit replacement and preserve command boundaries', () => {
  assert.deepEqual(parseCohortCommand(' !COHORTS CONTROL wave_2_13 '), { action: 'control', target: 'wave_2_13' });
  assert.deepEqual(parseCohortCommand('!cohorts unprotect scpc13 wave_2_13'), { action: 'control', source: 'scpc13', target: 'wave_2_13' });
  assert.deepEqual(parseCohortCommand('!cohorts retire SCPC-13'), { action: 'retire', target: 'SCPC-13' });
  assert.deepEqual(parseCohortCommand('!cohorts'), { action: 'panel' });
  assert.equal(parseCohortCommand('!cohortswrong'), null);
  assert.throws(() => parseCohortCommand('!cohorts unprotect scpc13'), /replacement/);
  assert.deepEqual(parseCohortCommand('!cohorts retire all'), { action: 'retire', target: 'all' });
});

test('cohort selection resolves only exact keys, guild IDs, and unambiguous normalized names', () => {
  const entries = [{ registryKey: 'scpc13', guildId: '123', name: 'SCPC-13' }, { registryKey: 'wave_2_13', guildId: '456', name: 'WAVE-2 (13)' }];
  assert.equal(resolveCohortTarget('SCPC-13', entries).registryKey, 'scpc13');
  assert.equal(resolveCohortTarget('wave_2_13', entries).guildId, '456');
  assert.equal(resolveCohortTarget('456', entries).registryKey, 'wave_2_13');
  assert.throws(() => resolveCohortTarget('all', entries), /Unknown or ambiguous/);
  assert.throws(() => resolveCohortTarget('scpc-13', [...entries, { name: 'SCPC 13' }]), /ambiguous/);
});

test('control transfer previews bind owner, originating guild, source control and expiry', () => {
  const preview = { actorId: 'mentor', guildId: 'origin', source: 'scpc13', target: 'wave', expires: 100 };
  const context = { userId: 'mentor', guildId: 'origin', controlKey: 'scpc13' };
  assert.equal(validateTransferPreview(preview, context, 50), preview);
  assert.throws(() => validateTransferPreview(preview, { ...context, userId: 'other' }, 50), /Only the supervisor/);
  assert.throws(() => validateTransferPreview(preview, { ...context, guildId: 'elsewhere' }, 50), /same server/);
  assert.throws(() => validateTransferPreview(preview, { ...context, controlKey: 'wave' }, 50), /Control has changed/);
  assert.throws(() => validateTransferPreview(preview, context, 100), /expired/);
  assert.throws(() => validateTransferPreview(null, context, 50), /expired/);
});

test('cohort manager derives stable registry keys from display names', () => {
  assert.equal(deriveRegistryKey(' EJP-14 / Evening '), 'ejp_14_evening');
  assert.throws(() => deriveRegistryKey('---'), /letters or numbers/);
});

test('cohort manager parses and deduplicates supervisor IDs', () => {
  assert.deepEqual(
    parseSupervisorIds('111111111111111111, 222222222222222222 111111111111111111'),
    ['111111111111111111', '222222222222222222'],
  );
  assert.throws(() => parseSupervisorIds('someone'), /Discord user IDs/);
});

test('server-local supervisor commands accept mentions and raw Discord IDs', () => {
  assert.deepEqual(parseSupervisorCommand('!supervisor'), { action: 'list', userId: '' });
  assert.deepEqual(parseSupervisorCommand('!supervisors list'), { action: 'list', userId: '' });
  assert.deepEqual(parseSupervisorCommand('!supervisor add <@!111111111111111111>'), {
    action: 'add',
    userId: '111111111111111111',
  });
  assert.deepEqual(parseSupervisorCommand('!supervisor remove 222222222222222222'), {
    action: 'remove',
    userId: '222222222222222222',
  });
  assert.equal(parseSupervisorCommand('!students'), null);
  assert.throws(() => parseSupervisorCommand('!supervisor add somebody'), /Discord ID/);
});

test('supervisor changes are idempotent and prevent self-lockout', () => {
  const current = ['111111111111111111', '222222222222222222'];
  assert.deepEqual(
    applySupervisorChange(current, 'add', '333333333333333333', '111111111111111111'),
    { ids: [...current, '333333333333333333'], changed: true },
  );
  assert.deepEqual(
    applySupervisorChange(current, 'add', current[1], current[0]),
    { ids: current, changed: false },
  );
  assert.deepEqual(
    applySupervisorChange(current, 'remove', current[1], current[0]),
    { ids: [current[0]], changed: true },
  );
  assert.throws(
    () => applySupervisorChange(current, 'remove', current[0], current[0]),
    /cannot remove yourself/,
  );
});

test('self-hosted supervisor changes cannot remove the server owner recovery account', () => {
  assert.throws(
    () => assertInstallerOwnerRetained('installer', 'remove', '111111111111111111', '111111111111111111'),
    /permanent recovery supervisor/,
  );
  assert.doesNotThrow(
    () => assertInstallerOwnerRetained('installer', 'remove', '222222222222222222', '111111111111111111'),
  );
  assert.doesNotThrow(
    () => assertInstallerOwnerRetained('multi', 'remove', '111111111111111111', '111111111111111111'),
  );
});

test('supervisor list is private and never creates a live mention', () => {
  const payload = supervisorListPayload({
    name: 'TEST',
    supervisorIds: ['111111111111111111'],
  });
  assert.match(payload.embeds[0].description, /111111111111111111/);
  assert.deepEqual(payload.allowedMentions, { parse: [] });
});

test('cohort manager accepts only a service-specific Render deploy hook', () => {
  const hook = validateDeployHookUrl(
    'https://api.render.com/deploy/srv-abc123?key=private',
    'srv-abc123',
  );
  assert.equal(hook.hostname, 'api.render.com');
  assert.throws(
    () => validateDeployHookUrl('https://example.com/deploy/srv-abc123?key=private'),
    /Render deploy hook/,
  );
  assert.throws(
    () => validateDeployHookUrl(
      'https://api.render.com/deploy/srv-other?key=private',
      'srv-abc123',
    ),
    /different Render service/,
  );
  assert.throws(
    () => validateDeployHookUrl('https://api.render.com/deploy/srv-abc123'),
    /Render deploy hook/,
  );
});
