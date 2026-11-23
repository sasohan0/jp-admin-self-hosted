'use strict';

const crypto = require('node:crypto');

const TOPIC_ALIASES = Object.freeze({
  frontend: 'frontend', html: 'frontend', css: 'frontend',
  javascript: 'javascript', js: 'javascript', typescript: 'javascript',
  react: 'react', reactjs: 'react', redux: 'react',
  next: 'nextjs', nextjs: 'nextjs', 'next.js': 'nextjs',
  backend: 'backend', api: 'backend', rest: 'backend',
  node: 'nodejs', nodejs: 'nodejs', express: 'nodejs',
  database: 'database', mongodb: 'database', postgresql: 'database', prisma: 'database',
  fullstack: 'fullstack', mern: 'fullstack', project: 'project',
});

const SOURCE_CATALOG = Object.freeze([
  { topic: 'React', url: 'https://github.com/sudheerj/reactjs-interview-questions' },
  { topic: 'JavaScript', url: 'https://github.com/sudheerj/javascript-interview-questions' },
  { topic: 'JavaScript interviews', url: 'https://github.com/rohan-paul/Awesome-JavaScript-Interviews' },
  { topic: 'React practice', url: 'https://github.com/greatfrontend/top-reactjs-interview-questions' },
  { topic: 'Next.js', url: 'https://github.com/mrhrifat/nextjs-interview-questions' },
]);

const CORE_TECHNICAL_BANK = Object.freeze([
  ['Explain your best project’s USP, one significant challenge, and how you proved your solution worked.', ['specific user problem and USP', 'clear technical challenge', 'evidence-led solution and trade-off', 'test, metric, or user result']],
  ['Show how you would debug a production problem that could be in the React frontend, Node backend, database, or deployment.', ['reproduce and bound the failing layer', 'browser, server, and platform evidence', 'smallest safe correction', 'regression check and monitoring']],
  ['Describe a fair and responsible use of AI while building software, including a prompt that improves the result.', ['disclose AI assistance honestly', 'give context, constraints, and desired format', 'verify code and claims independently', 'protect private data and understand the submitted work']],
  ['A MERN application works locally but fails after Vercel or another deployment. How do you investigate?', ['build/runtime logs and environment variables', 'client/server boundary and API URL', 'CORS, database/network access, and secrets', 'reproduce production configuration and verify the fix']],
]);

// Curated, original prompts based on the competencies covered by the linked
// open-source interview collections. Key points are scoring anchors, not a
// script that requires one exact wording from a student.
const TECHNICAL_BANK = Object.freeze({
  frontend: [
    ['How would you make a page usable with keyboard-only navigation?', ['semantic elements', 'focus order and visible focus', 'labels and accessible names', 'test with keyboard and accessibility tools']],
    ['A page is visually complete but slow. How would you find and improve the cause?', ['measure before changing', 'network and asset size', 'render-blocking or main-thread work', 'verify improvement with the same measurement']],
    ['Explain a responsive layout approach for a card grid.', ['mobile-first constraints', 'Grid or Flexbox choice', 'fluid sizing and breakpoints', 'content and accessibility testing']],
  ],
  javascript: [
    ['Explain the event loop using a promise, a timer, and synchronous code.', ['call stack', 'microtask queue', 'task or timer queue', 'observable execution order']],
    ['When would you use closure in a real application, and what risk can it create?', ['lexical scope', 'encapsulation or factory example', 'retained memory or stale values', 'clear mitigation']],
    ['How would you safely run several asynchronous requests when one may fail?', ['Promise.all versus allSettled', 'error boundary or try/catch', 'timeout or cancellation', 'partial-result policy']],
  ],
  react: [
    ['A component rerenders too often. How would you diagnose and fix it?', ['React DevTools profiler', 'state or context ownership', 'stable props and keys', 'memoization only after measurement']],
    ['Explain how effect dependencies should be chosen.', ['reactive values used by the effect', 'stale closure risk', 'cleanup', 'avoid suppressing dependency warnings blindly']],
    ['How would you design server-state loading, error, empty, and retry states?', ['explicit state model', 'request race or cancellation', 'cache or revalidation', 'accessible user feedback']],
  ],
  nextjs: [
    ['How do you decide whether data should be rendered on the server or client?', ['SEO and first response', 'interactivity', 'data sensitivity', 'cache and revalidation needs']],
    ['Explain a safe authentication boundary in a Next.js application.', ['server-side authorization', 'session or token validation', 'route or action protection', 'client checks are not security']],
    ['How would you diagnose a hydration mismatch?', ['server and client output differ', 'browser-only APIs or time/random values', 'inspect warning and minimal reproduction', 'move client-only work to an appropriate boundary']],
  ],
  backend: [
    ['Design an API endpoint that creates an order without creating duplicates on retries.', ['validation', 'idempotency key', 'transaction or atomic write', 'stable response and audit record']],
    ['How would you protect a public API from abuse?', ['authentication and authorization', 'validation and output limits', 'rate limiting', 'logging without leaking secrets']],
    ['An endpoint is intermittently slow. What evidence would you collect first?', ['latency distribution', 'structured logs or tracing', 'database and external dependency timing', 'reproduce and measure after fix']],
  ],
  nodejs: [
    ['Why can CPU-heavy work hurt a Node.js service, and how would you handle it?', ['event loop blocking', 'measure CPU and latency', 'worker thread or job queue', 'bounded concurrency']],
    ['How should an Express error boundary behave?', ['central error middleware', 'known versus unknown errors', 'safe client response', 'structured server logging']],
    ['How would you shut down a Node service without losing in-flight work?', ['stop accepting new work', 'drain requests and queues', 'close resources', 'bounded timeout and signal handling']],
  ],
  database: [
    ['A query becomes slow as data grows. How would you investigate it?', ['query plan', 'selectivity and indexes', 'avoid unnecessary columns or rows', 'measure write and storage trade-offs']],
    ['When is a database transaction necessary?', ['multi-step invariant', 'atomicity', 'isolation or concurrency example', 'rollback and retry policy']],
    ['How would you model uniqueness when several users may submit the same operation?', ['database unique constraint', 'natural or idempotency key', 'conflict handling', 'do not rely only on application checks']],
  ],
  fullstack: [
    ['Trace one user action from browser click to durable database change.', ['client state and validation', 'HTTP contract', 'server authorization and business rules', 'database result and user feedback']],
    ['How would you deploy a change that modifies both API and database schema?', ['backward-compatible migration', 'deployment order', 'monitoring and rollback', 'data backfill plan']],
    ['A user reports duplicated data. How would you locate the responsible layer?', ['reproduce with identity and timestamps', 'client retry behavior', 'API idempotency and logs', 'database constraints and repair']],
  ],
  project: [
    ['Choose one project decision you made and explain the trade-off.', ['problem and constraints', 'alternatives considered', 'evidence for choice', 'result and what would change next time']],
    ['Describe a difficult defect in your project and how you proved the fix.', ['reproduction', 'root cause', 'focused change', 'test or monitoring that prevents recurrence']],
    ['How does your project protect user data?', ['data classification', 'authorization', 'validation and secret handling', 'logging, retention, and recovery']],
  ],
});

const SOFT_SKILL_BANK = Object.freeze([
  ['Tell me about a time you disagreed with a teammate about implementation.', ['specific situation and shared goal', 'listened and clarified evidence', 'constructive action or experiment', 'result and learning']],
  ['A deadline is at risk and another person depends on your work. What do you do?', ['communicate early', 'explain impact and options', 'reprioritize or ask for help', 'agree next checkpoint and ownership']],
  ['Describe feedback that changed how you work.', ['specific feedback', 'ownership without defensiveness', 'observable action', 'measurable result or reflection']],
  ['A teammate makes a mistake during a stressful delivery. How would you speak and act?', ['respectful language', 'separate person from problem', 'shared problem-solving action', 'follow-up that prevents recurrence']],
  ['Describe a failure or rejection and how you recovered.', ['honest specific setback', 'constructive emotional response', 'action and learning', 'realistic optimism without blaming others']],
  ['Talk through a new problem when you do not yet know the answer.', ['clarifies constraints', 'breaks problem into testable parts', 'uses evidence and asks focused questions', 'reflects and adapts']],
]);

const ENGLISH_BANK = Object.freeze([
  ['Give a 60-second introduction: who you are as a developer, how and why you became one, and the value you can offer.', ['clear developer identity and strongest skill', 'credible motivation or learning path', 'one concrete project or result', 'concise relevant close']],
  ['Explain a technical problem to a non-technical client.', ['plain language', 'business impact', 'minimal necessary terminology', 'checks understanding and proposes next step']],
  ['Summarize a project incident and its resolution as a professional update.', ['context and impact', 'action taken', 'current status', 'next step without blame']],
]);

function normalizeTopic(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/^skill\s*[-:·]\s*/, '');
  if (TOPIC_ALIASES[raw]) return TOPIC_ALIASES[raw];
  for (const [alias, topic] of Object.entries(TOPIC_ALIASES).sort((a, b) => b[0].length - a[0].length)) {
    if (raw.includes(alias)) return topic;
  }
  return 'fullstack';
}

function stableIndex(seed, length, offset = 0) {
  const digest = crypto.createHash('sha256').update(`${seed}:${offset}`).digest();
  return digest.readUInt32BE(0) % length;
}

function questionSet({ weekStart, discordId, topic }) {
  const normalizedTopic = normalizeTopic(topic);
  const technical = TECHNICAL_BANK[normalizedTopic] || TECHNICAL_BANK.fullstack;
  const seed = `${weekStart}:${discordId}:${normalizedTopic}`;
  const rotated = technical.map((_, index) => technical[(stableIndex(seed, technical.length) + index) % technical.length]);
  const coreStart = stableIndex(seed, CORE_TECHNICAL_BANK.length, 3);
  const core = CORE_TECHNICAL_BANK.map((_, index) => CORE_TECHNICAL_BANK[(coreStart + index) % CORE_TECHNICAL_BANK.length]);
  const topicSources = {
    react: [SOURCE_CATALOG[0], SOURCE_CATALOG[3]], javascript: [SOURCE_CATALOG[1], SOURCE_CATALOG[2]],
    frontend: [SOURCE_CATALOG[2]], fullstack: [SOURCE_CATALOG[2]], backend: [SOURCE_CATALOG[2]],
    nodejs: [SOURCE_CATALOG[2]], database: [SOURCE_CATALOG[2]], project: [SOURCE_CATALOG[2]],
    nextjs: [SOURCE_CATALOG[4]],
  };
  const sources = topicSources[normalizedTopic] || [SOURCE_CATALOG[2]];
  const questions = [
    ...rotated.slice(0, 2).map(([question, keyPoints], index) => ({ dimension: 'Technical', question, keyPoints, source: sources[index % sources.length] })),
    ...core.map(([question, keyPoints]) => ({ dimension: 'Technical', question, keyPoints, source: SOURCE_CATALOG[2] })),
    (() => { const [question, keyPoints] = SOFT_SKILL_BANK[stableIndex(seed, SOFT_SKILL_BANK.length, 1)]; return { dimension: 'Interpersonal', question, keyPoints }; })(),
    (() => { const [question, keyPoints] = ENGLISH_BANK[stableIndex(seed, ENGLISH_BANK.length, 2)]; return { dimension: 'English', question, keyPoints }; })(),
  ];
  const id = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 12);
  return { id, topic: normalizedTopic, questions };
}

function validDimensionScore(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 10 ? Math.round(number * 10) / 10 : null;
}

function band(value) {
  if (value >= 8.5) return 'strong';
  if (value >= 7) return 'ready';
  if (value >= 5) return 'developing';
  return 'priority';
}

function buildFeedback({ topic, technical, interpersonal, english, strengths, weaknesses }) {
  const scores = { technical, interpersonal, english };
  const labels = { technical: 'technical depth', interpersonal: 'interpersonal judgement', english: 'English communication' };
  const ordered = Object.keys(scores).sort((a, b) => scores[b] - scores[a]);
  const strongest = labels[ordered[0]];
  const focus = labels[ordered.at(-1)];
  const next = {
    strong: 'Keep the standard high by practising concise evidence-backed answers.',
    ready: 'Add one more concrete example and explain trade-offs more explicitly.',
    developing: 'Practise with the supplied tools and answer using a clear situation–action–result structure.',
    priority: 'Rebuild the fundamentals, rehearse short answers aloud, and repeat a mock interview before referral.',
  }[band(scores[ordered.at(-1)])];
  return [
    `Strongest measured area: ${strongest}. Main development area: ${focus}.`,
    strengths ? `Observed strength: ${String(strengths).trim()}.` : '',
    weaknesses ? `Improvement note: ${String(weaknesses).trim()}.` : '',
    `${next} Technical preparation topic: ${normalizeTopic(topic)}.`,
  ].filter(Boolean).join(' ').slice(0, 1200);
}

function assessmentScore(input) {
  const technical = validDimensionScore(input.technical);
  const interpersonal = validDimensionScore(input.interpersonal);
  const english = validDimensionScore(input.english);
  if ([technical, interpersonal, english].includes(null)) {
    throw new Error('Technical, interpersonal, and English scores must each be from 0 to 10');
  }
  const weighted = technical * 3.5 + interpersonal * 1.5 + english;
  return {
    technical,
    interpersonal,
    english,
    weighted: Math.round(weighted * 10) / 10,
    feedback: buildFeedback({ ...input, technical, interpersonal, english }),
  };
}

module.exports = {
  CORE_TECHNICAL_BANK,
  ENGLISH_BANK,
  SOFT_SKILL_BANK,
  SOURCE_CATALOG,
  TECHNICAL_BANK,
  TOPIC_ALIASES,
  assessmentScore,
  buildFeedback,
  normalizeTopic,
  questionSet,
  validDimensionScore,
};
