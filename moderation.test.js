'use strict';

const assert = require('node:assert');
const {
  activeDates,
  parseTerminateCommand,
  summarizeEvidence,
} = require('./moderation');

assert.deepStrictEqual(
  parseTerminateCommand('!terminate <@!123456789012345678> repeated inactivity after mentor follow-up'),
  {
    action: 'terminate',
    discordId: '123456789012345678',
    reason: 'repeated inactivity after mentor follow-up',
  },
);
assert.deepStrictEqual(parseTerminateCommand('!terminationhistory'), { action: 'history' });
assert.deepStrictEqual(parseTerminateCommand('!terminate'), { action: 'help' });
assert.strictEqual(parseTerminateCommand('!studentstatus'), null);

assert.deepStrictEqual(activeDates({
  jobDays: { '2026-09-01': 2, '2026-09-02': 0 },
  outreachDays: { '2026-09-01': 1, '2026-09-03': 1 },
  workshopDays: {},
}), ['2026-09-01', '2026-09-03']);

assert.deepStrictEqual(summarizeEvidence({
  start: '2026-09-01', end: '2026-09-03', jobTarget: 3,
  scheduledJobKeys: ['2026-09-01', '2026-09-02', '2026-09-03'],
  performance: {
    jobs: 4, jobDays: { '2026-09-01': 3, '2026-09-03': 1 },
    outreach: 2, outreachDays: { '2026-09-02': 2 }, interviews: 1, workshops: 0,
    questionAnswers: 3, communicationPractices: 2,
  },
  absence: { absentDays: 2, longestStreak: 2, absentDates: ['2026-09-01', '2026-09-03'] },
  recordedSessions: 3, warningCount: 1,
}), {
  periodStart: '2026-09-01', periodEnd: '2026-09-03', activeDays: 3,
  lastActiveDate: '2026-09-03', applications: 4, applicationGapDays: 2,
  applicationGapDates: ['2026-09-02', '2026-09-03'], outreach: 2, interviews: 1,
  workshops: 0, questions: 3, communication: 2, absences: 2, longestAbsenceStreak: 2,
  absenceDates: ['2026-09-01', '2026-09-03'], recordedSessions: 3, warningCount: 1,
});

console.log('moderation tests passed');
