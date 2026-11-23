'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const {
  buildSetupRows,
  channelName,
  classifyHubMessage,
  defaultLeaderCount,
  mergedHub,
  parseRegionalCommand,
  parsePollOptions,
  programDue,
  rankCommitments,
  resolveHub,
  setupRecommendedKeys,
  routineForDay,
  WEEKLY_ROUTINE,
} = require('./regional-hubs');

assert.deepStrictEqual(resolveHub('dhaka'), { key: 'dhaka', kind: 'division', label: 'Dhaka' });
assert.deepStrictEqual(resolveHub('remote-focus'), { key: 'remote', kind: 'remote', label: 'Remote Focus' });
assert.strictEqual(resolveHub('abroad'), null);
assert.strictEqual(resolveHub('invented place'), null);

assert.deepStrictEqual(parseRegionalCommand('!regional enable Dhaka'), { action: 'enable', hub: 'Dhaka' });
assert.deepStrictEqual(parseRegionalCommand('!regional setup'), { action: 'setup', minimum: 3 });
assert.deepStrictEqual(parseRegionalCommand('!regional setup 5'), { action: 'setup', minimum: 5 });
assert.deepStrictEqual(parseRegionalCommand('!regional survey remote open'), { action: 'survey', hub: 'remote', mode: 'open' });
assert.deepStrictEqual(parseRegionalCommand('!regional leaders set sylhet 3'), {
  action: 'leaders', mode: 'set', hub: 'sylhet', value: '3',
});
assert.deepStrictEqual(parseRegionalCommand('!regional rules dhaka Share verified jobs only'), {
  action: 'rules', hub: 'dhaka', value: 'Share verified jobs only',
});
assert.deepStrictEqual(parseRegionalCommand('!regional target dhaka jobs 3'), {
  action: 'target', hub: 'dhaka', value: 'jobs 3',
});
assert.deepStrictEqual(parseRegionalCommand('!regional routine all'), { action: 'routine', hub: 'all' });
assert.deepStrictEqual(parseRegionalCommand('!regional poll dhaka | Best focus? | Interviews | Outreach'), {
  action: 'poll', hub: 'dhaka', question: 'Best focus?', options: ['Interviews', 'Outreach'],
});
assert.deepStrictEqual(parseRegionalCommand('!regional merge dhaka,sylhet confirm'), {
  action: 'merge', hubs: ['dhaka', 'sylhet'], confirmed: true,
});
assert.deepStrictEqual(parseRegionalCommand('!regional autopoll on 3'), { action: 'autopoll', mode: 'on', days: 3 });
assert.strictEqual(parseRegionalCommand('!dailyprogress'), null);

assert.deepStrictEqual(parsePollOptions('One\nTwo\nOne'), ['One', 'Two']);
assert.strictEqual(WEEKLY_ROUTINE.length, 5);
assert.strictEqual(routineForDay('UTC', new Date('2026-09-14T12:00:00Z')).day, 'Monday');
assert.strictEqual(programDue('', 7, '2026-09-15'), true);
assert.strictEqual(programDue('2026-09-10', 7, '2026-09-15'), false);
assert.strictEqual(programDue('2026-09-08', 7, '2026-09-15'), true);

assert.strictEqual(classifyHubMessage('[JOB] https://example.com/job Backend role'), 'job');
assert.strictEqual(classifyHubMessage('Job: missing link'), 'discussion');
assert.strictEqual(classifyHubMessage('[OUTREACH] contacted two recruiters'), 'outreach');
assert.strictEqual(classifyHubMessage('[MEETING] Friday 8 PM'), 'meeting');
assert.strictEqual(classifyHubMessage('Who wants to pair on outreach?'), 'discussion');
assert.strictEqual(classifyHubMessage('!regional status'), '');

assert.strictEqual(defaultLeaderCount('division', 20), 2);
assert.strictEqual(defaultLeaderCount('division', 21), 3);
assert.strictEqual(defaultLeaderCount('remote', 30), 3);
assert.strictEqual(defaultLeaderCount('remote', 31), 4);

assert.deepStrictEqual(setupRecommendedKeys([
  { hub: { key: 'dhaka' }, count: 12 },
  { hub: { key: 'sylhet' }, count: 2 },
  { hub: { key: 'remote' }, count: 3 },
]), ['dhaka', 'remote']);

const setupRows = buildSetupRows([
  { hub: resolveHub('dhaka'), count: 12 },
  { hub: resolveHub('barishal'), count: 2 },
  { hub: resolveHub('sylhet'), count: 1 },
  { hub: resolveHub('remote'), count: 2 },
], { hubs: {} }, 3);
assert.deepStrictEqual(setupRecommendedKeys(setupRows, 3), ['dhaka', 'small-regions']);
assert.deepStrictEqual(setupRows.find(row => row.hub.key === 'small-regions').hub.divisions, ['Barishal', 'Sylhet']);
assert.strictEqual(channelName(setupRows.find(row => row.hub.key === 'small-regions').hub), 'barishal-sylhet-regions');

const merged = mergedHub({ hubs: {
  dhaka: { key: 'dhaka', kind: 'division', label: 'Dhaka', enabled: true },
  remote: { key: 'remote', kind: 'remote', label: 'Remote Focus', enabled: true },
} }, ['dhaka', 'remote']);
assert.strictEqual(merged.kind, 'merged');
assert.deepStrictEqual(merged.sourceHubKeys, ['dhaka', 'remote']);
assert.ok(merged.roleNames.includes('Division · Dhaka'));

assert.deepStrictEqual(rankCommitments([
  { discordId: '1', hours: 12, jobs: 2 },
  { discordId: '2', hours: 8, jobs: 3 },
  { discordId: '3', hours: 20, jobs: 1 },
]).map(item => item.discordId), ['2', '3', '1']);

const source = fs.readFileSync(require.resolve('./regional-hubs'), 'utf8');
const applyAck = source.indexOf("if (action === 'apply' && interaction.isButton())");
const submitAck = source.indexOf("if (action === 'submit' && interaction.isModalSubmit())", applyAck);
const durableRead = source.indexOf('const config = await loadConfig(cohort);', submitAck);
assert.ok(applyAck >= 0 && submitAck > applyAck && durableRead > submitAck,
  'leader interactions must be acknowledged before the first durable state read');

console.log('regional hub tests passed');
