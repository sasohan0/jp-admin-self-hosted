'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DHAKA_AREAS_BY_ZONE,
  DHAKA_SUBREGIONS,
  PROJECT_TYPES,
  englishLevel,
  expectedRoleNames,
  isManagedProfileRoleName,
  missingRoleProfileFields,
  normalizeSkills,
  normalizeProjectTypes,
  profileFromRoleNames,
  roleProfile,
  zoneForSubregion,
} = require('./role-profile');

test('role profile makes Dhaka area conditional and normalizes intake vocabulary', () => {
  assert.deepEqual(roleProfile({
    region: 'Dhaka', subregion: 'mirpur', availability: 'Full-time job ready now',
    jobFocus: 'Hybrid (interested in Remote and Onsite)', englishCommunication: '4',
    education: 'CSE — Graduate',
    studyStage: 'University 3rd Year',
    technologies: 'Laravel, Python, React Native', projectTypes: 'ERP, SaaS',
  }), {
    division: 'Dhaka', dhakaZone: 'West & North-West', subregion: 'Mirpur', availability: 'full_time',
    jobFocus: 'hybrid', englishLevel: 'advanced', education: 'CSE Graduate',
    studyStage: 'University 3rd Year',
    skills: ['Laravel', 'Python', 'React Native'], projectTypes: ['ERP', 'SaaS'],
  });
  assert.equal(roleProfile({ region: 'Sylhet', subregion: 'Beanibazar' }).subregion, '');
});

test('complete managed Discord roles can recover a missing intake state record', () => {
  assert.deepEqual(profileFromRoleNames([
    '@everyone', 'Active Student', 'Division · Dhaka', 'Dhaka Area · Savar',
    'Availability · Full-Time Ready', 'Work Mode · Onsite', 'English · Basic',
    'Education · Diploma CST',
    'Study Status · Diploma 7th–8th Semester / Final',
    'Skill · JavaScript', 'Skill · PostgreSQL',
  ]), {
    division: 'Dhaka', dhakaZone: 'Greater Dhaka', subregion: 'Savar', availability: 'full_time',
    jobFocus: 'onsite', englishLevel: 'basic', education: 'Diploma CST',
    studyStage: 'Diploma 7th–8th Semester / Final',
    skills: ['JavaScript', 'PostgreSQL'], projectTypes: [],
  });
});

test('role names are independent categories and never fruit teams', () => {
  const roles = expectedRoleNames({
    division: 'Dhaka', subregion: 'Uttara', availability: 'limited',
    jobFocus: 'remote', englishLevel: 'expert', education: 'CSE Undergraduate',
    studyStage: 'University 2nd Year',
    skills: ['Django', 'n8n'],
  });
  assert.deepEqual(roles, [
    'Division · Dhaka', 'Dhaka Zone · North & North-East', 'Dhaka Area · Uttara', 'Availability · Limited',
    'Work Mode · Remote', 'English · Expert', 'Education · CSE Undergraduate',
    'Study Status · University 2nd Year',
    'Skill · Django', 'Skill · n8n',
  ]);
  assert.equal(roles.some(name => /mango|jackfruit/i.test(name)), false);
  assert.equal(roles.every(isManagedProfileRoleName), true);
});

test('Dhaka and project catalogs are bounded, unique, canonical, and backwards compatible', () => {
  assert.equal(Object.keys(DHAKA_AREAS_BY_ZONE).length, 6);
  assert.equal(new Set(DHAKA_SUBREGIONS).size, DHAKA_SUBREGIONS.length);
  for (const areas of Object.values(DHAKA_AREAS_BY_ZONE)) assert.ok(areas.length > 0 && areas.length <= 25);
  assert.ok(PROJECT_TYPES.length > 0 && PROJECT_TYPES.length <= 25);
  assert.equal(roleProfile({ region: 'Dhaka', subregion: 'Mirpur Section 12' }).subregion, 'Mirpur');
  assert.equal(roleProfile({ region: 'Dhaka', subregion: 'South Keraniganj' }).subregion, 'Keraniganj');
  assert.equal(zoneForSubregion('Narayanganj'), 'Greater Dhaka');
  assert.deepEqual(normalizeProjectTypes('ecommerce, learning management system, ERP'),
    ['E-Commerce', 'EdTech / LMS', 'ERP']);
  assert.deepEqual(expectedRoleNames({ projectTypes: ['SaaS', 'No production project yet'] }), ['Project · SaaS']);
});

test('truthful still-learning choice satisfies collection without claiming a skill role', () => {
  assert.deepEqual(normalizeSkills('Still learning / no production-ready skill yet'),
    ['Still learning / no production-ready skill yet']);
  assert.deepEqual(expectedRoleNames({ skills: ['Still learning / no production-ready skill yet'] }), []);
});

test('missing-role audit requires Dhaka area only for Dhaka', () => {
  const common = { availability: 'limited', jobFocus: 'remote', englishLevel: 'basic', education: 'HSC', studyStage: 'HSC 2nd Year / Board Candidate', skills: ['Linux'] };
  assert.deepEqual(missingRoleProfileFields({ ...common, division: 'Sylhet' }), []);
  assert.deepEqual(missingRoleProfileFields({ ...common, division: 'Dhaka' }), ['Dhaka area']);
  assert.equal(englishLevel(5), 'expert');
  assert.equal(englishLevel(3), 'advanced');
  assert.equal(englishLevel(1), 'basic');
});

test('study status keeps exact university years and diploma semester bands', () => {
  assert.equal(roleProfile({ studyStage: 'University 1st Year' }).studyStage, 'University 1st Year');
  assert.equal(roleProfile({ studyStage: 'University 3rd Year' }).studyStage, 'University 3rd Year');
  assert.equal(roleProfile({ studyStage: 'Diploma 5th–6th Semester' }).studyStage, 'Diploma 5th–6th Semester');
  assert.equal(roleProfile({ studyStage: 'University 1st–3rd year' }).studyStage,
    'University 1st–3rd Year (Unspecified)');
  assert.deepEqual(missingRoleProfileFields({
    division: 'Sylhet', availability: 'limited', jobFocus: 'remote',
    englishLevel: 'basic', education: 'CSE Undergraduate',
    studyStage: 'University 1st–3rd year', skills: ['JavaScript'],
  }), ['exact study status']);
});
