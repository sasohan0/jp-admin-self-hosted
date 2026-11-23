// Pure route selection for the cross-server job forwarder.
// Keeping the migration decision outside Discord code makes it testable and
// prevents a stale persisted destination from silently overriding a new safe
// default after deployment.

function cleanId(value) {
  const id = String(value || '').trim();
  return /^\d{17,20}$/.test(id) ? id : '';
}

function resolveForwarderRoute({
  persistedSource,
  persistedDestination,
  defaultSource,
  defaultDestination,
  deprecatedDestinationIds = [],
}) {
  const fallbackSource = cleanId(defaultSource);
  const fallbackDestination = cleanId(defaultDestination);
  const storedSource = cleanId(persistedSource);
  const storedDestination = cleanId(persistedDestination);
  const deprecated = new Set(deprecatedDestinationIds.map(cleanId).filter(Boolean));

  const source = storedSource || fallbackSource;
  const shouldMigrateDestination = Boolean(
    storedDestination && fallbackDestination && deprecated.has(storedDestination)
  );
  const destination = shouldMigrateDestination
    ? fallbackDestination
    : (storedDestination || fallbackDestination);

  return {
    source,
    destination,
    migratedDestination: shouldMigrateDestination,
  };
}

function forwarderRuntimeStatus({ desiredEnabled, stateLoaded = true, routeReady = false }) {
  if (!stateLoaded) return 'UNKNOWN';
  if (!desiredEnabled) return 'OFF';
  return routeReady ? 'ON' : 'WAITING';
}

function roleValues(roles) {
  return Array.from(roles || [])
    .map(entry => Array.isArray(entry) ? entry[1] : entry)
    .filter(role => role?.id && role?.name);
}

function normalizeForwardRoleName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[·•|_\-–—]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function remapRoleMentions(content, sourceRoles, destinationRoles) {
  const sourceById = new Map(roleValues(sourceRoles).map(role => [String(role.id), role]));
  const destination = roleValues(destinationRoles);

  return String(content || '').replace(/<@&(\d{17,20})>/g, (_mention, sourceId) => {
    const source = sourceById.get(sourceId);
    if (!source) return '@role';

    const exact = destination.filter(role => role.name.toLowerCase() === source.name.toLowerCase());
    const normalized = exact.length
      ? exact
      : destination.filter(role => normalizeForwardRoleName(role.name) === normalizeForwardRoleName(source.name));
    return normalized.length === 1 ? `<@&${normalized[0].id}>` : `@${source.name}`;
  });
}

module.exports = {
  cleanId,
  forwarderRuntimeStatus,
  normalizeForwardRoleName,
  remapRoleMentions,
  resolveForwarderRoute,
};
