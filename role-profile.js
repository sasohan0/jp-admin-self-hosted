'use strict';

const DIVISIONS = Object.freeze([
  'Barishal', 'Chattogram', 'Dhaka', 'Khulna', 'Mymensingh',
  'Rajshahi', 'Rangpur', 'Sylhet', 'Abroad', 'Other',
]);

// Keep every zone below Discord's 25-option select-menu limit. The web intake
// can render the flattened list, while the Discord fallback asks for a zone
// first and then shows only that zone's areas.
const DHAKA_AREAS_BY_ZONE = Object.freeze({
  'North & North-East': Object.freeze([
    'Gulshan', 'Banani', 'Banani DOHS', 'Baridhara', 'Baridhara DOHS',
    'Bashundhara R/A', 'Kuril', 'Khilkhet', 'Nikunja', 'Uttara',
    'Uttarkhan', 'Dakshinkhan', 'Badda', 'Shahjadpur', 'Aftabnagar',
    'Rampura', 'Banasree',
  ]),
  Central: Object.freeze([
    'Tejgaon', 'Mohakhali', 'Mohakhali DOHS', 'Agargaon',
    'Sher-e-Bangla Nagar', 'Karwan Bazar', 'Panthapath', 'Farmgate',
    'Green Road', 'Kalabagan', 'Sukrabad', 'Moghbazar', 'Eskaton',
    'Malibagh', 'Shantinagar', 'Kakrail', 'Bailey Road',
  ]),
  'West & North-West': Object.freeze([
    'Mirpur', 'Mirpur DOHS', 'Pallabi', 'Shewrapara', 'Kazipara',
    'Cantonment', 'Kafrul', 'Vasantek', 'Ibrahimpur', 'Mohammadpur',
    'Adabor', 'Shyamoli', 'Kalyanpur', 'Lalmatia',
  ]),
  'South & South-East': Object.freeze([
    'Dhanmondi', 'Hazaribagh', 'Rayerbazar', 'Shahbagh', 'Ramna',
    'Segunbagicha', 'Motijheel', 'Dilkusha', 'Paltan', 'Bijoynagar',
    'Khilgaon', 'Goran', 'Basabo', 'Mugda', 'Maniknagar', 'Jatrabari',
    'Sayedabad', 'Kazla', 'Donia', 'Demra', 'Matuail',
  ]),
  'Old Dhaka': Object.freeze([
    'Old Dhaka', 'Wari', 'Narinda', 'Gandaria', 'Swamibagh', 'Tikatuli',
    'Sadarghat', 'Kotwali', 'Islampur', 'Babu Bazar', 'Lalbagh',
    'Chawkbazar', 'Sutrapur', 'Bangshal', 'Armanitola', 'Kamrangirchar',
  ]),
  'Greater Dhaka': Object.freeze([
    'Savar', 'Ashulia', 'Dhamrai', 'Keraniganj', 'Tongi', 'Gazipur',
    'Kaliakoir', 'Narayanganj', 'Siddhirganj', 'Other Dhaka',
  ]),
});
const DHAKA_ZONES = Object.freeze(Object.keys(DHAKA_AREAS_BY_ZONE));
const DHAKA_SUBREGIONS = Object.freeze(Object.values(DHAKA_AREAS_BY_ZONE).flat());

// Discord select menus allow at most 25 options. This list deliberately keeps
// the mentor-requested specialisms plus the most common web-stack skills and a
// truthful no-production-skill choice.
const SKILLS = Object.freeze([
  'Laravel', 'Shopify', 'React Native', 'WordPress / Elementor', 'UI / UX',
  'Flutter', 'PostgreSQL', 'Prisma', 'Django', 'Python', 'C++', 'Linux',
  'DevOps', 'n8n', 'AI Engineering', 'AI Agents', 'Machine Learning',
  'Data Science', 'Data Analytics', 'Networking', 'JavaScript', 'TypeScript',
  'React.js', 'Node.js', 'Still learning / no production-ready skill yet',
]);

// Project domains are intentionally independent from technologies: someone
// may have worked on several product types with the same stack. Twenty-five
// choices fit both Google Forms and one Discord multi-select.
const PROJECT_TYPES = Object.freeze([
  'ERP', 'CRM', 'E-Commerce', 'SaaS', 'Marketplace', 'FinTech',
  'EdTech / LMS', 'HealthTech', 'HR / Payroll', 'Inventory / Warehouse',
  'POS / Retail', 'Accounting / Billing', 'Logistics / Delivery',
  'Booking / Reservation', 'Social / Community', 'Content / CMS',
  'Project / Task Management', 'Customer Support / Helpdesk',
  'Analytics / BI', 'IoT / Automation', 'AI / ML Application',
  'Developer Tools / API Platform', 'Cybersecurity',
  'Public Sector / GovTech', 'No production project yet',
]);

const READINESS_ROLES = Object.freeze({
  full_time: 'Availability · Full-Time Ready',
  limited: 'Availability · Limited',
  study: 'Availability · Study First',
});

const WORK_MODE_ROLES = Object.freeze({
  remote: 'Work Mode · Remote',
  onsite: 'Work Mode · Onsite',
  hybrid: 'Work Mode · Hybrid',
});

const ENGLISH_ROLES = Object.freeze({
  basic: 'English · Basic',
  advanced: 'English · Advanced',
  expert: 'English · Expert',
});

const EDUCATION_BACKGROUNDS = Object.freeze([
  'CSE Graduate',
  'CSE Undergraduate',
  'Non-Tech Graduate',
  'Non-Tech Undergraduate',
  'SSC',
  'HSC',
  'Diploma CST',
  'Diploma Non-Tech',
  'Other',
]);

const STUDY_STATUSES = Object.freeze([
  'Graduated / Not Currently Studying',
  "Master's Student",
  'University 4th / Final Year',
  'University 3rd Year',
  'University 2nd Year',
  'University 1st Year',
  'Diploma 7th–8th Semester / Final',
  'Diploma 5th–6th Semester',
  'Diploma 3rd–4th Semester',
  'Diploma 1st–2nd Semester',
  'HSC 2nd Year / Board Candidate',
  'HSC 1st Year',
  'SSC / School Student',
  'Other Study Status',
]);

const LEGACY_IDENTITY_PREFIX = 'Bootcamp · ';
const DIVISION_PREFIX = 'Division · ';
const SUBREGION_PREFIX = 'Dhaka Area · ';
const DHAKA_ZONE_PREFIX = 'Dhaka Zone · ';
const SKILL_PREFIX = 'Skill · ';
const PROJECT_PREFIX = 'Project · ';
const EDUCATION_PREFIX = 'Education · ';
const STUDY_STATUS_PREFIX = 'Study Status · ';

function clean(value) {
  return String(value || '').replace(/[\r\n@]/g, ' ').replace(/\s+/g, ' ').trim();
}

function canonicalFromList(value, values) {
  const normalized = canonicalToken(value);
  return values.find(item => canonicalToken(item) === normalized) || '';
}

function canonicalToken(value) {
  return clean(value).toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function normalizeDivision(value) {
  const raw = clean(value);
  if (!raw) return '';
  const aliases = {
    'outside bangladesh': 'Abroad', overseas: 'Abroad', foreign: 'Abroad',
    dhaka: 'Dhaka', chittagong: 'Chattogram', chattogram: 'Chattogram',
  };
  return aliases[raw.toLowerCase()] || canonicalFromList(raw, DIVISIONS) || 'Other';
}

function normalizeSubregion(value, division) {
  if (normalizeDivision(division) !== 'Dhaka') return '';
  const raw = clean(value);
  if (!raw) return '';
  const exact = canonicalFromList(raw, DHAKA_SUBREGIONS);
  if (exact) return exact;
  const token = canonicalToken(raw);
  const aliases = [
    [/^(mirpur)(\s+(section\s*)?\d+(\.5)?)?|talatola$/, 'Mirpur'],
    [/^south banasree$/, 'Banasree'], [/^kuratoli$/, 'Kuril'],
    [/^nikunja\s*[12]$/, 'Nikunja'], [/^uttara\s+(sector\s*)?\d+$/, 'Uttara'],
    [/^(middle|north|south|merul) badda$/, 'Badda'],
    [/^tejgaon industrial( area)?$/, 'Tejgaon'],
    [/^(south|north) keraniganj$/, 'Keraniganj'],
    [/^gazipur sadar$/, 'Gazipur'], [/^chandana chowrasta$/, 'Gazipur'],
    [/^savar (city|cantonment)$/, 'Savar'], [/^dhaka epz|^depz$/, 'Ashulia'],
    [/^puran dhaka$/, 'Old Dhaka'], [/^new eskaton|^old eskaton$/, 'Eskaton'],
    [/^purana paltan|^naya paltan$/, 'Paltan'],
  ];
  return aliases.find(([pattern]) => pattern.test(token))?.[1] || 'Other Dhaka';
}

function normalizeDhakaZone(value) {
  return canonicalFromList(value, DHAKA_ZONES);
}

function zoneForSubregion(value) {
  const area = canonicalFromList(value, DHAKA_SUBREGIONS);
  if (!area) return '';
  return DHAKA_ZONES.find(zone => DHAKA_AREAS_BY_ZONE[zone].includes(area)) || '';
}

function normalizeAvailability(value) {
  const raw = clean(value).toLowerCase();
  if (!raw) return '';
  if (raw === 'full_time' || raw.includes('full-time') || raw.includes('full time')) return 'full_time';
  if (raw === 'limited' || raw.includes('limited')) return 'limited';
  if (raw === 'study' || raw.includes('study first') || raw.includes('not job searching')) return 'study';
  return '';
}

function normalizeWorkMode(value) {
  const raw = clean(value).toLowerCase();
  if (raw.includes('hybrid') || (raw.includes('remote') && raw.includes('onsite'))) return 'hybrid';
  if (raw.includes('remote')) return 'remote';
  if (raw.includes('onsite') || raw.includes('on-site')) return 'onsite';
  return '';
}

function englishLevel(value) {
  const raw = clean(value).toLowerCase();
  if (ENGLISH_ROLES[raw]) return raw;
  const score = Number(raw);
  if (Number.isFinite(score)) {
    if (score >= 5) return 'expert';
    if (score >= 3) return 'advanced';
    if (score >= 1) return 'basic';
  }
  if (raw.includes('expert') || raw.includes('fluent')) return 'expert';
  if (raw.includes('advanced') || raw.includes('intermediate')) return 'advanced';
  if (raw.includes('basic') || raw.includes('beginner')) return 'basic';
  return '';
}

function normalizeEducation(value) {
  const raw = clean(value).toLowerCase().replace(/[·•|_\-–—]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const aliases = {
    'cse student': 'CSE Undergraduate',
    'cse undergraduate': 'CSE Undergraduate',
    'cse graduate': 'CSE Graduate',
    'non cse student': 'Non-Tech Undergraduate',
    'non cse undergraduate': 'Non-Tech Undergraduate',
    'non tech student': 'Non-Tech Undergraduate',
    'non tech undergraduate': 'Non-Tech Undergraduate',
    'non cse graduate': 'Non-Tech Graduate',
    'non tech graduate': 'Non-Tech Graduate',
    ssc: 'SSC',
    hsc: 'HSC',
    diploma: 'Diploma CST',
    'diploma cst': 'Diploma CST',
    'diploma computer science': 'Diploma CST',
    'diploma non tech': 'Diploma Non-Tech',
    other: 'Other',
  };
  return aliases[raw] || 'Other';
}

function normalizeStudyStatus(value) {
  const raw = clean(value).toLowerCase();
  if (!raw) return '';
  const exact = canonicalFromList(raw, STUDY_STATUSES);
  if (exact) return exact;
  // Older intake forms combined three university years. Preserve that answer
  // honestly until the student selects an exact year in the fallback form.
  if (raw === 'university_early' || raw.includes('1st–3rd') || raw.includes('1st-3rd') || raw.includes('early university')) return 'University 1st–3rd Year (Unspecified)';
  if (raw === 'graduated' || raw.includes('graduated') || raw.includes('not studying')) return 'Graduated / Not Currently Studying';
  if (raw.includes('master')) return "Master's Student";
  if (raw === 'university_final' || /university.*(4th|final)|(4th|final).*university/.test(raw)) return 'University 4th / Final Year';
  if (/university.*3rd|3rd.*university/.test(raw)) return 'University 3rd Year';
  if (/university.*2nd|2nd.*university/.test(raw)) return 'University 2nd Year';
  if (/university.*1st|1st.*university/.test(raw)) return 'University 1st Year';
  if (/diploma.*(7th|8th|final)|(7th|8th|final).*diploma/.test(raw)) return 'Diploma 7th–8th Semester / Final';
  if (/diploma.*(5th|6th)|(5th|6th).*diploma/.test(raw)) return 'Diploma 5th–6th Semester';
  if (/diploma.*(3rd|4th)|(3rd|4th).*diploma/.test(raw)) return 'Diploma 3rd–4th Semester';
  if (/diploma.*(1st|2nd)|(1st|2nd).*diploma/.test(raw)) return 'Diploma 1st–2nd Semester';
  if (raw === 'college' || /hsc.*(2nd|board)|(2nd|board).*hsc|college.*(2nd|board)/.test(raw)) return 'HSC 2nd Year / Board Candidate';
  if (/hsc.*1st|1st.*hsc|college.*1st/.test(raw)) return 'HSC 1st Year';
  if (raw === 'school' || raw.includes('school') || raw.includes('ssc')) return 'SSC / School Student';
  return 'Other Study Status';
}

const SKILL_ALIASES = Object.freeze({
  wordpress: 'WordPress / Elementor', elementor: 'WordPress / Elementor',
  'wordpress/elementor': 'WordPress / Elementor', uiux: 'UI / UX', 'ui/ux': 'UI / UX',
  devops: 'DevOps', 'ai agent': 'AI Agents', 'ai agents': 'AI Agents',
  'react native': 'React Native', react: 'React.js', node: 'Node.js',
  cpp: 'C++', 'c / c++': 'C++', cplusplus: 'C++',
});

function normalizeSkills(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(/[,;\n]+/);
  const result = [];
  for (const item of values) {
    const raw = clean(item);
    if (!raw) continue;
    const canonical = canonicalFromList(raw, SKILLS) || SKILL_ALIASES[raw.toLowerCase()] || '';
    if (canonical && !result.includes(canonical)) result.push(canonical);
  }
  return result;
}

const PROJECT_TYPE_ALIASES = Object.freeze({
  ecommerce: 'E-Commerce', 'e commerce': 'E-Commerce', 'e-commerce': 'E-Commerce',
  saas: 'SaaS', fintech: 'FinTech', edtech: 'EdTech / LMS', lms: 'EdTech / LMS',
  'learning management system': 'EdTech / LMS',
  healthtech: 'HealthTech', pos: 'POS / Retail', cms: 'Content / CMS',
  bi: 'Analytics / BI', iot: 'IoT / Automation', govtech: 'Public Sector / GovTech',
  'ai application': 'AI / ML Application', 'ml application': 'AI / ML Application',
  'api platform': 'Developer Tools / API Platform', helpdesk: 'Customer Support / Helpdesk',
});

function normalizeProjectTypes(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(/[,;\n]+/);
  const result = [];
  for (const item of values) {
    const raw = clean(item);
    if (!raw) continue;
    const canonical = canonicalFromList(raw, PROJECT_TYPES) || PROJECT_TYPE_ALIASES[canonicalToken(raw)] || '';
    if (canonical && !result.includes(canonical)) result.push(canonical);
  }
  return result;
}

function roleProfile(input = {}) {
  const division = normalizeDivision(input.division || input.region);
  const subregion = normalizeSubregion(input.subregion, division);
  return {
    division,
    dhakaZone: zoneForSubregion(subregion) || normalizeDhakaZone(input.dhakaZone),
    subregion,
    availability: normalizeAvailability(input.availability),
    jobFocus: normalizeWorkMode(input.jobFocus),
    englishLevel: englishLevel(input.englishLevel || input.englishCommunication),
    education: normalizeEducation(input.education),
    studyStage: normalizeStudyStatus(input.studyStage),
    skills: normalizeSkills(input.skills || input.technologies),
    projectTypes: normalizeProjectTypes(input.projectTypes || input.projectDomains),
  };
}

function missingRoleProfileFields(input = {}) {
  const profile = roleProfile(input);
  const missing = [];
  if (!profile.division) missing.push('division');
  if (profile.division === 'Dhaka' && !profile.subregion) missing.push('Dhaka area');
  if (!profile.availability) missing.push('availability');
  if (!profile.jobFocus) missing.push('job preference');
  if (!profile.englishLevel) missing.push('English level');
  if (!profile.education) missing.push('education');
  if (!profile.studyStage) missing.push('study status');
  else if (profile.studyStage.endsWith('(Unspecified)')) missing.push('exact study status');
  if (!profile.skills.length) missing.push('skills');
  return missing;
}

function expectedRoleNames(input = {}) {
  const profile = roleProfile(input);
  const roles = [];
  if (profile.division) roles.push(`${DIVISION_PREFIX}${profile.division}`);
  if (profile.dhakaZone) roles.push(`${DHAKA_ZONE_PREFIX}${profile.dhakaZone}`);
  if (profile.subregion) roles.push(`${SUBREGION_PREFIX}${profile.subregion}`);
  if (READINESS_ROLES[profile.availability]) roles.push(READINESS_ROLES[profile.availability]);
  if (WORK_MODE_ROLES[profile.jobFocus]) roles.push(WORK_MODE_ROLES[profile.jobFocus]);
  if (ENGLISH_ROLES[profile.englishLevel]) roles.push(ENGLISH_ROLES[profile.englishLevel]);
  if (profile.education) roles.push(`${EDUCATION_PREFIX}${profile.education}`);
  if (profile.studyStage) roles.push(`${STUDY_STATUS_PREFIX}${profile.studyStage}`);
  for (const skill of profile.skills) {
    if (!skill.startsWith('Still learning')) roles.push(`${SKILL_PREFIX}${skill}`);
  }
  for (const projectType of profile.projectTypes) {
    if (!projectType.startsWith('No production')) roles.push(`${PROJECT_PREFIX}${projectType}`);
  }
  return roles;
}

function profileFromRoleNames(roleNames = []) {
  const names = [...new Set(roleNames.map(clean).filter(Boolean))];
  const divisionName = names.find(name => name.startsWith(DIVISION_PREFIX)) || '';
  const subregionName = names.find(name => name.startsWith(SUBREGION_PREFIX)) || '';
  const educationName = names.find(name => name.startsWith(EDUCATION_PREFIX)) || '';
  const studyStatusName = names.find(name => name.startsWith(STUDY_STATUS_PREFIX)) || '';
  const reverse = values => Object.entries(values)
    .find(([, roleName]) => names.includes(roleName))?.[0] || '';
  const subregion = canonicalFromList(subregionName.slice(SUBREGION_PREFIX.length), DHAKA_SUBREGIONS);
  return {
    division: canonicalFromList(divisionName.slice(DIVISION_PREFIX.length), DIVISIONS),
    dhakaZone: normalizeDhakaZone((names.find(name => name.startsWith(DHAKA_ZONE_PREFIX)) || '')
      .slice(DHAKA_ZONE_PREFIX.length)) || zoneForSubregion(subregion),
    subregion,
    availability: reverse(READINESS_ROLES),
    jobFocus: reverse(WORK_MODE_ROLES),
    englishLevel: reverse(ENGLISH_ROLES),
    education: normalizeEducation(educationName.slice(EDUCATION_PREFIX.length)),
    studyStage: normalizeStudyStatus(studyStatusName.slice(STUDY_STATUS_PREFIX.length)),
    skills: normalizeSkills(names
      .filter(name => name.startsWith(SKILL_PREFIX))
      .map(name => name.slice(SKILL_PREFIX.length))),
    projectTypes: normalizeProjectTypes(names
      .filter(name => name.startsWith(PROJECT_PREFIX))
      .map(name => name.slice(PROJECT_PREFIX.length))),
  };
}

function isManagedProfileRoleName(name) {
  const value = String(name || '');
  return value.startsWith(DIVISION_PREFIX) || value.startsWith(DHAKA_ZONE_PREFIX) ||
    value.startsWith(SUBREGION_PREFIX) || value.startsWith(SKILL_PREFIX) ||
    value.startsWith(PROJECT_PREFIX) || value.startsWith(EDUCATION_PREFIX) ||
    value.startsWith(STUDY_STATUS_PREFIX) || Object.values(READINESS_ROLES).includes(value) ||
    Object.values(WORK_MODE_ROLES).includes(value) || Object.values(ENGLISH_ROLES).includes(value);
}

module.exports = {
  DHAKA_AREAS_BY_ZONE,
  DHAKA_SUBREGIONS,
  DHAKA_ZONES,
  DHAKA_ZONE_PREFIX,
  DIVISIONS,
  DIVISION_PREFIX,
  ENGLISH_ROLES,
  EDUCATION_BACKGROUNDS,
  EDUCATION_PREFIX,
  LEGACY_IDENTITY_PREFIX,
  READINESS_ROLES,
  PROJECT_PREFIX,
  PROJECT_TYPES,
  SKILLS,
  SKILL_PREFIX,
  STUDY_STATUSES,
  STUDY_STATUS_PREFIX,
  SUBREGION_PREFIX,
  WORK_MODE_ROLES,
  englishLevel,
  expectedRoleNames,
  isManagedProfileRoleName,
  missingRoleProfileFields,
  normalizeAvailability,
  normalizeDivision,
  normalizeEducation,
  normalizeDhakaZone,
  normalizeProjectTypes,
  normalizeStudyStatus,
  normalizeSkills,
  normalizeSubregion,
  normalizeWorkMode,
  profileFromRoleNames,
  roleProfile,
  zoneForSubregion,
};
