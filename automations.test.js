const test = require('node:test');
const assert = require('node:assert/strict');

const { isAutomationCommand, KEYS, PARENTS, STARTER_ON, parseAutomationTargets } = require('./automations');

test('automation switch command does not collide with the control-center alias', () => {
  assert.equal(isAutomationCommand('!automation'), true);
  assert.equal(isAutomationCommand('!automation stop jobs'), true);
  assert.equal(isAutomationCommand('!automationconfig'), false);
});

test('activity prompts and escalations have individually controllable child switches', () => {
  for (const key of [
    'outreachprompt', 'interviewprompt', 'communicationprompt',
    'attendancewarning', 'jobemergency', 'interviewfollowup',
  ]) assert.ok(KEYS[key]);
  assert.equal(PARENTS.outreachprompt, 'activityprompts');
  assert.equal(PARENTS.jobemergency, 'escalations');
});

test('Dawn special workshops have an independent opt-in switch', () => {
  assert.match(KEYS.specialworkshop, /Dawn Focus/);
});

test('regional hubs are opt-in and their report follows the hub switch', () => {
  assert.equal(PARENTS.regionalreport, 'regional');
  assert.equal(STARTER_ON.includes('regional'), false);
  assert.equal(STARTER_ON.includes('regionalreport'), false);
});

test('new cohort starter preset keeps only quiet essential automations active', () => {
  assert.deepEqual(STARTER_ON, ['attendance', 'jobs', 'contentsync', 'progress']);
  for (const key of ['outreach', 'questions', 'workshop', 'rtbr', 'discipline', 'activityprompts']) {
    assert.equal(STARTER_ON.includes(key), false);
  }
});

test('one automation command can start or stop multiple unique keys', () => {
  assert.deepEqual(parseAutomationTargets('attendance jobs,contentsync jobs'), [
    'attendance', 'jobs', 'contentsync',
  ]);
  assert.deepEqual(parseAutomationTargets('all'), Object.keys(KEYS));
});
