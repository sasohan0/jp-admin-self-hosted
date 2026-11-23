// Shared, rate-limit-aware bulk Discord member fetch.
//
// Discord uses gateway opcode 8 for a full guild member request. Repeating
// that request for every onboarding answer can be rate limited. Keep one
// in-flight request per guild, reuse a recent successful result, and retry a
// bounded rate-limit response without letting it become an unhandled promise.

const recent = new Map(); // guildId -> { at, members }
const inFlight = new Map(); // guildId -> Promise<Collection>

const DEFAULT_FRESH_MS = 2 * 60 * 1000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_TIMEOUT_MS = 30000;
const REST_PAGE_SIZE = 1000;
const REST_MAX_PAGES = 20;

function gatewayRetryDelayMs(error, fallbackMs = 30000) {
  const candidates = [
    error?.retryAfter,
    error?.retry_after,
    error?.data?.retry_after,
    error?.rawError?.retry_after,
  ];
  for (const candidate of candidates) {
    const value = Number(candidate);
    if (!Number.isFinite(value) || value <= 0) continue;
    return Math.min(60000, Math.max(1000, value < 1000 ? value * 1000 : value));
  }
  const match = String(error?.message || '').match(/retry after\s+([\d.]+)\s*seconds?/i);
  if (match) return Math.min(60000, Math.max(1000, Number(match[1]) * 1000));
  return fallbackMs;
}

function isGatewayMemberRateLimit(error) {
  return error?.name === 'GatewayRateLimitError' ||
    /opcode\s*8.*rate limit|gatewayratelimiterror|rate limited/i.test(String(error?.message || ''));
}

function isGatewayMemberTimeout(error) {
  return error?.name === 'GuildMembersTimeout' ||
    /members? didn'?t arrive in time|guild members?.*tim(?:e|ed) ?out/i.test(String(error?.message || ''));
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchWithRetry(guild, options) {
  let lastError;
  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    try {
      const members = await guild.members.fetch({ time: options.timeoutMs });
      recent.set(guild.id, { at: Date.now(), members });
      return members;
    } catch (error) {
      lastError = error;
      if (!isGatewayMemberRateLimit(error) || attempt === options.maxRetries) throw error;
      await wait(gatewayRetryDelayMs(error) + 500);
    }
  }
  throw lastError;
}

// Discord's full member fetch uses gateway opcode 8. A healthy gateway can
// occasionally acknowledge the request without delivering the member chunks
// before discord.js' timeout. The REST list is an independent, paginated path
// and is safe only when every page is received. Never return a partial page set.
async function fetchMembersViaRest(guild, options = {}) {
  if (typeof guild?.members?.list !== 'function') {
    throw new Error('Discord REST member listing is unavailable');
  }
  const pageSize = Math.min(REST_PAGE_SIZE, Math.max(1, Number(options.pageSize) || REST_PAGE_SIZE));
  const maxPages = Math.min(REST_MAX_PAGES, Math.max(1, Number(options.maxPages) || REST_MAX_PAGES));
  const members = new Map();
  let after;

  for (let page = 0; page < maxPages; page++) {
    const batch = await guild.members.list({ limit: pageSize, ...(after ? { after } : {}) });
    const values = [...batch.values()];
    for (const member of values) members.set(String(member.id), member);
    if (values.length < pageSize) return members;
    const nextAfter = String(values.at(-1)?.id || '');
    if (!nextAfter || nextAfter === after) {
      throw new Error('Discord REST member pagination made no progress');
    }
    after = nextAfter;
  }
  throw new Error(`Discord REST member listing exceeded the safe ${maxPages * pageSize}-member limit`);
}

async function fetchWithFallback(guild, options) {
  let gatewayError;
  try {
    return await fetchWithRetry(guild, options);
  } catch (error) {
    gatewayError = error;
  }

  if (options.restFallback === false) throw gatewayError;
  try {
    const members = await fetchMembersViaRest(guild, options);
    recent.set(guild.id, { at: Date.now(), members });
    console.warn(`[discord-members] ${guild.id}: gateway member refresh failed; complete REST fallback recovered ${members.size} member(s)`);
    return members;
  } catch (restError) {
    const error = new Error(
      `Discord member refresh failed (gateway: ${String(gatewayError?.message || gatewayError).slice(0, 160)}; ` +
      `REST fallback: ${String(restError?.message || restError).slice(0, 160)})`,
    );
    error.gatewayError = gatewayError;
    error.restError = restError;
    error.transient = isGatewayMemberTimeout(gatewayError) || isGatewayMemberRateLimit(gatewayError);
    throw error;
  }
}

function fetchGuildMembers(guild, options = {}) {
  if (!guild?.id || !guild.members?.fetch) {
    return Promise.reject(new Error('Discord guild member manager is unavailable'));
  }
  const freshMs = Number.isFinite(options.freshMs) ? options.freshMs : DEFAULT_FRESH_MS;
  const cached = recent.get(guild.id);
  if (!options.force && cached && Date.now() - cached.at <= freshMs) {
    return Promise.resolve(cached.members);
  }
  if (inFlight.has(guild.id)) return inFlight.get(guild.id);

  const request = fetchWithFallback(guild, {
    maxRetries: Number.isInteger(options.maxRetries) ? options.maxRetries : DEFAULT_MAX_RETRIES,
    timeoutMs: Number.isInteger(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS,
    restFallback: options.restFallback,
    pageSize: options.pageSize,
    maxPages: options.maxPages,
  });
  inFlight.set(guild.id, request);
  request.then(
    () => { if (inFlight.get(guild.id) === request) inFlight.delete(guild.id); },
    () => { if (inFlight.get(guild.id) === request) inFlight.delete(guild.id); },
  );
  return request;
}

function clearGuildMemberCache(guildId) {
  recent.delete(String(guildId || ''));
}

module.exports = {
  clearGuildMemberCache,
  fetchGuildMembers,
  fetchMembersViaRest,
  gatewayRetryDelayMs,
  isGatewayMemberRateLimit,
  isGatewayMemberTimeout,
};
