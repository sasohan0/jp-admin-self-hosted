// ============================================================
//  groq.js - shared AI helper
//  • sequential queue (2.5 s gap) - never hits rate limits
//  • multi-key rotation: set GROQ_API_KEYS=key1,key2,... (or
//    single GROQ_API_KEY); on 429 the next key takes over
//  • getStatus() reads Groq's rate-limit headers for !groqstatus
// ============================================================
const cfg = require('./config');
const models = [...new Set([cfg.groq?.model, 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'].filter(Boolean))];
let modelIndex = 0;

const keys = (process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || '')
  .split(',').map(k => k.trim()).filter(Boolean);
let keyIndex = 0;
let lastHeaders = {};

let queue = Promise.resolve();
const GAP_MS = 2500;

function askJson(messages) {
  const job = queue.then(() => callGroq(messages));
  queue = job.then(() => sleep(GAP_MS), () => sleep(GAP_MS));
  return job;
}

async function callGroq(messages, attempt = 0) {
  if (!keys.length) throw new Error('GROQ_API_KEY(S) not set');
  const model = models[modelIndex];
  const gptOss = model.startsWith('openai/gpt-oss-');
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${keys[keyIndex]}`,
    },
    body: JSON.stringify({
      model, messages,
      temperature: 0.3, max_completion_tokens: 900,
      ...(gptOss ? { reasoning_effort: 'low', include_reasoning: false } : {}),
      response_format: { type: 'json_object' },
    }),
  });
  captureHeaders(res);
  if (res.status === 429 && attempt < keys.length) {
    keyIndex = (keyIndex + 1) % keys.length;
    console.warn(`[groq] 429 - rotating to key #${keyIndex + 1}`);
    await sleep(1500);
    return callGroq(messages, attempt + 1);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const code = String(data?.error?.code || '');
    if (modelIndex < models.length - 1 && (res.status === 404 || code === 'model_decommissioned')) {
      modelIndex++;
      console.warn(`[groq] Model unavailable. Switching to ${models[modelIndex]}`);
      return callGroq(messages, attempt);
    }
    throw new Error(`Groq request failed (HTTP ${res.status})`);
  }
  const text = (data?.choices?.[0]?.message?.content || '').replace(/```json|```/g, '').trim();
  try { return JSON.parse(text); }
  catch { throw new Error('Groq returned an invalid JSON completion'); }
}

function captureHeaders(res) {
  const grab = (n) => res.headers.get(n);
  lastHeaders = {
    keyNumber: keyIndex + 1,
    remainingRequests: grab('x-ratelimit-remaining-requests'),
    limitRequests: grab('x-ratelimit-limit-requests'),
    remainingTokens: grab('x-ratelimit-remaining-tokens'),
    limitTokens: grab('x-ratelimit-limit-tokens'),
    resetRequests: grab('x-ratelimit-reset-requests'),
    at: new Date().toISOString(),
  };
}

// live probe: tiny request just to refresh headers
async function getStatus() {
  let available = false;
  try {
    const response = await askJson([
      { role: 'system', content: 'Respond ONLY with JSON: {"ok":true}' },
      { role: 'user', content: 'ping' },
    ]);
    available = response?.ok === true;
  } catch (e) { /* headers may still have been captured */ }
  return { keysConfigured: keys.length, model: models[modelIndex], available, ...lastHeaders };
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
module.exports = { askJson, getStatus };
