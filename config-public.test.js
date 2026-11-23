const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'config.js'), 'utf8');

function publicConfig(env) {
  const sandbox = {
    process: { env },
    module: { exports: {} },
    require(name) { throw new Error(`Public package cannot require ${name}`); },
  };
  vm.runInNewContext(source, sandbox, { filename: 'config.js' });
  return sandbox.module.exports;
}

test('public installer works without the production legacy identity module', () => {
  assert.equal(publicConfig({ JP_INSTALLER_MODE: 'true' }).mode, 'installer');
});

test('public isolated deployment works without the production legacy identity module', () => {
  const config = publicConfig({
    COHORT_NAME: 'Example',
    COHORT_GUILD_ID: '123456789012345678',
    COHORT_SUPERVISOR_IDS: '223456789012345678',
    COHORT_API_URL: 'https://example.invalid/exec',
    COHORT_API_KEY: 'test-key',
  });
  assert.equal(config.mode, 'isolated');
  assert.equal(config.cohorts.length, 1);
});

test('public registry deployment works without the production legacy identity module', () => {
  const config = publicConfig({
    COHORT_REGISTRY_JSON: JSON.stringify([{
      key: 'example', name: 'Example', guildId: '123456789012345678',
      supervisorIds: ['223456789012345678'],
    }]),
    EXAMPLE_API_URL: 'https://example.invalid/exec',
    EXAMPLE_API_KEY: 'test-key',
  });
  assert.equal(config.mode, 'multi');
  assert.equal(config.cohorts[0].registryKey, 'example');
});

test('actual legacy mode still requires its production identity module', () => {
  assert.throws(() => publicConfig({}), /cannot require .\/legacy-cohort/);
});
