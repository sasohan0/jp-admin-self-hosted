'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assessmentScore, normalizeTopic, questionSet } = require('./interview-assessment');

test('mock interview question sets are deterministic and dimension complete', () => {
  const input = { weekStart: '2026-09-27', discordId: '123456789012345678', topic: 'React.js' };
  const first = questionSet(input);
  assert.deepEqual(first, questionSet(input));
  assert.equal(first.topic, 'react');
  assert.equal(first.questions.filter(item => item.dimension === 'Technical').length, 6);
  assert.equal(first.questions.filter(item => item.dimension === 'Interpersonal').length, 1);
  assert.equal(first.questions.filter(item => item.dimension === 'English').length, 1);
  assert.match(first.questions.map(item => item.question).join('\n'), /AI|prompt/i);
  assert.match(first.questions.map(item => item.question).join('\n'), /project.*USP/i);
  assert.ok(first.questions.every(item => item.keyPoints.length >= 4));
});

test('topic aliases remain robust for Discord skill-role labels', () => {
  assert.equal(normalizeTopic('Skill · React.js'), 'react');
  assert.equal(normalizeTopic('Node.js / Express'), 'nodejs');
  assert.equal(normalizeTopic('unknown skill'), 'fullstack');
});

test('mock interview scoring is bounded, weighted to 60, and gives deterministic feedback', () => {
  const scored = assessmentScore({
    topic: 'backend', technical: 8, interpersonal: 7, english: 6,
    strengths: 'Explained idempotency clearly', weaknesses: 'Use shorter answers',
  });
  assert.equal(scored.weighted, 44.5);
  assert.match(scored.feedback, /Strongest measured area: technical depth/);
  assert.match(scored.feedback, /idempotency/);
  assert.throws(() => assessmentScore({ technical: 11, interpersonal: 5, english: 5 }), /0 to 10/);
});
