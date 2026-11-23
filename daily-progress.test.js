'use strict';

const assert = require('node:assert');
const {
  activeDayCount,
  buildCarryover,
  profileChecklist,
  progressBand,
  progressBar,
  scoreStudent,
} = require('./daily-progress');

assert.strictEqual(progressBand(85).label, 'Golden');
assert.strictEqual(progressBand(70).label, 'Green');
assert.strictEqual(progressBand(50).label, 'Yellow');
assert.strictEqual(progressBand(49).label, 'Needs focus');
assert.strictEqual(progressBar(70), '███████░░░');
assert.deepStrictEqual(buildCarryover(15, 30, 20), { normal: 15, carry: 10, today: 25 });
assert.deepStrictEqual(buildCarryover(15, 15, 20), { normal: 15, carry: 0, today: 15 });

const profile = profileChecklist({
  discordId: '1', username: 'student', resume: 'https://resume', projects: [{ link: 'https://project' }],
}, { sheetId: 'sheet' });
assert.strictEqual(profile.done, 4);
assert.strictEqual(activeDayCount({
  jobDays: { '2026-09-01': 3 },
  outreachDays: { '2026-09-01': 1, '2026-09-02': 1 },
  communicationDays: { '2026-09-03': 1 },
}), 3);

const score = scoreStudent({
  profile,
  today: { jobs: 15, outreach: 3 },
  week: { attendance: 5, interviews: 1, communicationPractices: 3, workshops: 3 },
  targets: { dailyApplications: 15, dailyOutreach: 3, attendance: 5, interviews: 1, communicationPractices: 3, workshops: 3 },
});
assert.strictEqual(score.percent, 100);
assert.strictEqual(score.band.label, 'Golden');

console.log('daily progress tests passed');
