function dateKey(date, timezone) {
  return date.toLocaleDateString('en-CA', { timeZone: timezone });
}

function shiftDateKey(key, days) {
  const date = new Date(`${key}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function currentWorkWeek(date, timezone) {
  const end = dateKey(date, timezone);
  const weekday = new Date(`${end}T00:00:00Z`).getUTCDay();
  const start = shiftDateKey(end, -weekday);
  const keys = [];
  for (let key = start; key <= end; key = shiftDateKey(key, 1)) keys.push(key);
  return { start, end, keys };
}

function referralWeek(date, timezone) {
  const current = currentWorkWeek(date, timezone);
  const wednesday = shiftDateKey(current.start, 3);
  const end = current.end < wednesday ? current.end : wednesday;
  const keys = [];
  for (let key = current.start; key <= end; key = shiftDateKey(key, 1)) keys.push(key);
  return { start: current.start, end, publicationEnd: wednesday, keys };
}

function rankWeeklyStudents(students) {
  return [...students].sort((a, b) =>
    (Number(b.jobs) || 0) - (Number(a.jobs) || 0) ||
    (Number(b.attendance) || 0) - (Number(a.attendance) || 0) ||
    (Number(b.interviews) || 0) - (Number(a.interviews) || 0) ||
    (Number(b.outreach) || 0) - (Number(a.outreach) || 0) ||
    (Number(b.communicationPractices) || 0) - (Number(a.communicationPractices) || 0) ||
    String(a.name || '').localeCompare(String(b.name || ''))
  );
}

function boundedRatio(value, target) {
  const actual = Math.max(0, Number(value) || 0);
  const required = Math.max(0, Number(target) || 0);
  return required > 0 ? Math.min(1, actual / required) : (actual > 0 ? 1 : 0);
}

// Keep interview and activity points on the same 60/40 scale. A pending
// interview contributes no points until an assessment is saved.
function hasMockInterview(student) {
  return student.mockInterviewComplete !== false &&
    [student.technical, student.interpersonal, student.english].every(value =>
      String(value ?? '').trim() !== '' && Number.isFinite(Number(value)));
}

function weeklyTopScore(student, targets = {}) {
  const assessed = hasMockInterview(student);
  const technical = assessed ? Math.max(0, Math.min(10, Number(student.technical))) : null;
  const interpersonal = assessed ? Math.max(0, Math.min(10, Number(student.interpersonal))) : null;
  const english = assessed ? Math.max(0, Math.min(10, Number(student.english))) : null;
  const interview = assessed ? Math.round((technical * 3.5 + interpersonal * 1.5 + english) * 10) / 10 : null;
  const jobTarget = Math.max(1, Number(targets.dailyApplications) || 15);
  const targetDays = Object.values(student.jobDays || {}).filter(value => Number(value) >= jobTarget).length;
  const activity = {
    attendance: 10 * boundedRatio(student.attendance, targets.attendance || 5),
    jobs: 7 * boundedRatio(student.jobs, targets.applications || 25),
    consistency: 3 * boundedRatio(targetDays, targets.jobDays || 5),
    interviews: 3 * boundedRatio(student.interviews, targets.interviews || 1),
    jobTasks: 2 * boundedRatio(student.jobTasks, targets.jobTasks || 1),
    outreach: 5 * boundedRatio(student.outreach, targets.outreach || 15),
    questions: 4 * boundedRatio(student.questionScore, targets.questionScore || 20),
    communication: 3 * boundedRatio(student.communicationPractices, targets.communicationPractices || 3),
    workshops: 3 * boundedRatio(student.workshops, targets.workshops || 3),
  };
  const activityScore = Math.round(Object.values(activity).reduce((sum, value) => sum + value, 0) * 10) / 10;
  const penalties = [];
  if ((Number(student.attendance) || 0) < 2) penalties.push({ code: 'attendance-under-2', points: -10 });
  if ((Number(student.jobs) || 0) < 25) penalties.push({ code: 'applications-under-25', points: -10 });
  const penalty = penalties.reduce((sum, item) => sum + item.points, 0);
  return {
    mockInterviewComplete: assessed,
    technical, interpersonal, english,
    interview,
    activity: activityScore,
    activityComponents: Object.fromEntries(Object.entries(activity).map(([key, value]) => [key, Math.round(value * 10) / 10])),
    penalty,
    penalties,
    total: Math.max(0, Math.round((interview + activityScore + penalty) * 10) / 10),
  };
}

function rankWeeklyTopStudents(students, targets = {}, limit = 10) {
  return (students || [])
    .filter(Boolean)
    .map(student => ({ ...student, ...weeklyTopScore(student, targets) }))
    .filter(student => student.mockInterviewComplete || student.activity > 0)
    .sort((a, b) => b.total - a.total || (b.interview ?? -1) - (a.interview ?? -1) || b.activity - a.activity ||
      (Number(b.attendance) || 0) - (Number(a.attendance) || 0) ||
      (Number(b.jobs) || 0) - (Number(a.jobs) || 0) ||
      String(a.name || a.email || '').localeCompare(String(b.name || b.email || '')))
    .slice(0, Math.max(1, Math.min(25, Number(limit) || 10)))
    .map((student, index) => ({ ...student, rank: index + 1 }));
}

function metricProgress(student, targets, key) {
  const value = Number(student[key]) || 0;
  const target = Number(targets?.[key]) || 0;
  return target > 0 ? `${value}/${target}` : String(value);
}

function trackedActiveDays(student) {
  const days = new Set();
  for (const field of ['jobDays', 'outreachDays', 'workshopDays', 'communicationDays']) {
    for (const [key, value] of Object.entries(student?.[field] || {})) {
      if (Number(value) > 0) days.add(key);
    }
  }
  return days.size;
}

function weeklyLine(student, position, targets) {
  const medal = position === 1 ? '🥇' : position === 2 ? '🥈' : position === 3 ? '🥉' : `**${position}.**`;
  const rtbr = Number(student.rtbrRank) > 0
    ? `#${Number(student.rtbrRank)} · ${Number(student.rtbrPoints) || 0} pts`
    : `${Number(student.rtbrPoints) || 0} pts`;
  return `${medal} **${student.name}** — Apps **${metricProgress(student, targets, 'jobs')}** | Attendance **${metricProgress(student, targets, 'attendance')}** | Active days **${trackedActiveDays(student)}** | Total interviews **${metricProgress(student, targets, 'interviews')}** | Outreach ${metricProgress(student, targets, 'outreach')} | Communication ${metricProgress(student, targets, 'communicationPractices')} | Workshops ${metricProgress(student, targets, 'workshops')} | RTBR **${rtbr}**`;
}

module.exports = {
  boundedRatio,
  currentWorkWeek,
  dateKey,
  metricProgress,
  rankWeeklyStudents,
  rankWeeklyTopStudents,
  referralWeek,
  shiftDateKey,
  trackedActiveDays,
  weeklyLine,
  weeklyTopScore,
};
