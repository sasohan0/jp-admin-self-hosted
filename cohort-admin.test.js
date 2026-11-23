const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCreateFormsRequest, upgradeRoleProfileFields } = require('./cohort-admin');
const { STUDY_STATUSES } = require('./role-profile');

test('attendance-only form creation accepts clear mentor-friendly spellings', () => {
  for (const command of [
    'attendance WAVE-2',
    'attendance-only WAVE-2',
    'attendanceform WAVE-2',
    'attendance form WAVE-2',
    'only attendance WAVE-2',
  ]) {
    assert.deepEqual(parseCreateFormsRequest(command, 'Fallback'), {
      attendanceOnly: true,
      name: 'WAVE-2',
      kinds: ['attendance'],
    });
  }
});

test('legacy form creation still builds both forms', () => {
  assert.deepEqual(parseCreateFormsRequest('WAVE-2', 'Fallback'), {
    attendanceOnly: false,
    name: 'WAVE-2',
    kinds: ['enrollment', 'attendance'],
  });
});

test('role-field upgrade preserves unrelated custom questions and durable field IDs', () => {
  const upgraded = upgradeRoleProfileFields({
    version: 1,
    enrollment: { title: 'Custom', description: '', collectEmail: false, fields: [
      { key: 'education', id: 'keep-education', title: 'Old education', type: 'choice', choices: ['Old'] },
      { key: 'studyStage', id: 'keep-study', title: 'Old study', type: 'choice', choices: ['Old'] },
      { id: 'custom-question', title: 'Keep me', type: 'paragraph' },
    ] },
    attendance: { title: 'Attendance', description: '', collectEmail: true, fields: [] },
  });
  assert.equal(upgraded.enrollment.fields.find(field => field.key === 'education').id, 'keep-education');
  assert.equal(upgraded.enrollment.fields.find(field => field.key === 'studyStage').id, 'keep-study');
  assert.deepEqual(upgraded.enrollment.fields.find(field => field.key === 'studyStage').choices, [...STUDY_STATUSES]);
  assert.ok(upgraded.enrollment.fields.some(field => field.id === 'custom-question'));
});
