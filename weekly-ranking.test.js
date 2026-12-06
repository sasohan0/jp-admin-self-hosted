const test = require('node:test');
const assert = require('node:assert/strict');
const { currentWorkWeek, rankWeeklyStudents, rankWeeklyTopStudents, referralWeek, weeklyLine, weeklyTopScore } = require('./weekly-ranking');

test('currentWorkWeek starts Sunday and includes the current cohort date', () => {
  const range = currentWorkWeek(new Date('2026-07-16T12:00:00Z'), 'Asia/Dhaka');
  assert.deepEqual(range, {
    start: '2026-07-12',
    end: '2026-07-16',
    keys: ['2026-07-12', '2026-07-13', '2026-07-14', '2026-07-15', '2026-07-16'],
  });
});

test('referral week closes on Wednesday even when manually rerun later', () => {
  assert.deepEqual(referralWeek(new Date('2026-07-17T12:00:00Z'), 'Asia/Dhaka'), {
    start: '2026-07-12', end: '2026-07-15', publicationEnd: '2026-07-15',
    keys: ['2026-07-12', '2026-07-13', '2026-07-14', '2026-07-15'],
  });
});

test('ranking uses applications and attendance as the two primary metrics', () => {
  const ranked = rankWeeklyStudents([
    { name: 'Attendance wins tie', jobs: 20, attendance: 5, interviews: 0 },
    { name: 'More interviews', jobs: 20, attendance: 4, interviews: 10 },
    { name: 'Most applications', jobs: 21, attendance: 0, interviews: 0 },
  ]);
  assert.deepEqual(ranked.map(s => s.name), ['Most applications', 'Attendance wins tie', 'More interviews']);
});

test('public weekly line contains performance but no private contact field', () => {
  const line = weeklyLine(
    { name: 'Student', jobs: 9, attendance: 4, interviews: 3, rtbrRank: 2, rtbrPoints: 31, phone: '01700000000', jobDays: { '2026-07-12': 2 }, outreachDays: { '2026-07-12': 1, '2026-07-13': 1 } },
    1,
    { jobs: 50, attendance: 5 }
  );
  assert.match(line, /Apps \*\*9\/50\*\*/);
  assert.match(line, /Attendance \*\*4\/5\*\*/);
  assert.match(line, /Total interviews \*\*3\*\*/);
  assert.match(line, /Active days \*\*2\*\*/);
  assert.match(line, /RTBR \*\*#2 · 31 pts\*\*/);
  assert.doesNotMatch(line, /01700000000|phone|whatsapp/i);
});

test('referral readiness is interview-led, bounded, and applies explicit minimum penalties', () => {
  const score = weeklyTopScore({
    technical: 8, interpersonal: 7, english: 9,
    attendance: 1, jobs: 24, jobDays: { a: 15 }, interviews: 5,
    outreach: 100, questionScore: 100, communicationPractices: 100, workshops: 100,
  }, {
    attendance: 5, applications: 75, dailyApplications: 15, jobDays: 5,
    interviews: 1, outreach: 15, questionScore: 20, communicationPractices: 3, workshops: 3,
  });
  assert.equal(score.interview, 47.5);
  assert.equal(score.penalty, -20);
  assert.deepEqual(score.penalties.map(item => item.code), ['attendance-under-2', 'applications-under-25']);
  assert.ok(score.activity <= 40);
});

test('top ranking includes active unassessed students and uses stable measurable tie breakers', () => {
  const targets = { attendance: 5, applications: 25, dailyApplications: 5, jobDays: 5 };
  const ranked = rankWeeklyTopStudents([
    { name: 'No interview', technical: '', interpersonal: '', english: '', attendance: 5, jobs: 50 },
    { name: 'Higher attendance', technical: 8, interpersonal: 8, english: 8, attendance: 5, jobs: 25 },
    { name: 'Lower attendance', technical: 8, interpersonal: 8, english: 8, attendance: 4, jobs: 25 },
  ], targets, 10);
  assert.deepEqual(ranked.map(item => item.name), ['Higher attendance', 'Lower attendance', 'No interview']);
  assert.deepEqual(ranked.map(item => item.rank), [1, 2, 3]);
  assert.equal(ranked[2].interview, null);
});
