'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { preparationPayload, questionPanel } = require('./mock-interviews');

test('preparation guidance mentions only selected pending students and includes every supplied repository and tool', () => {
  const payload = preparationPayload(
    { name: 'Cohort' },
    [{ discordId: '123456789012345678' }, { discordId: '223456789012345678' }],
    { start: '2026-09-27', end: '2026-09-30' },
  );
  assert.equal(payload.content, '<@123456789012345678> <@223456789012345678>');
  assert.deepEqual(payload.allowedMentions.users, ['123456789012345678', '223456789012345678']);
  const text = payload.embeds[0].data.description;
  for (const fragment of [
    'notebook.google.com', 'speak-more', 'reactjs-interview-questions',
    'javascript-interview-questions', 'Awesome-JavaScript-Interviews',
    'top-reactjs-interview-questions', 'nextjs-interview-questions',
  ]) assert.match(text, new RegExp(fragment, 'i'));
});

test('mentor interview panel includes answer anchors and repository attribution', () => {
  const member = { id: '123456789012345678', displayName: 'Student' };
  const { set, payload } = questionPanel(member, { start: '2026-09-27' }, 'react');
  assert.equal(set.questions.filter(question => question.dimension === 'Technical').length, 6);
  assert.match(payload.embeds[0].data.description, /Key points:/);
  assert.match(payload.embeds[0].data.description, /github\.com/);
  assert.equal(payload.components[0].components[0].data.custom_id.includes(member.id), true);
});
