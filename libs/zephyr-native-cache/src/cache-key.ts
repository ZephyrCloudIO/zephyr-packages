const VOLATILE_QUERY_KEYS = new Set(['_', 'cachebust', 'cachebuster', 't', 'timestamp']);

let reactNativePlatform: { OS?: unknown } | undefined;

/**
 * Platform of the running app. Required on first use, not at import: the MF runtime
 * plugin imports this module before React Native is set up.
 */
function getRuntimePlatform(): string | undefined {
  reactNativePlatform ??= require('react-native').Platform as { OS?: unknown };
  const os = reactNativePlatform?.OS;
  return typeof os === 'string' ? os : undefined;
}

/**
 * Canonical identity for bundle bytes. Metro query flags are content-sensitive and must
 * be retained; only known cache-busting keys are discarded. Sorting makes callers with
 * different parameter order converge on the same cache entry.
 *
 * Metro 0.88 adds `platform` to the split bundle paths it writes into release bundles
 * (`exposed/App.bundle?platform=android&modulesOnly=true&runModule=false`); earlier
 * versions leave it out, as do the URLs built from the manifest. A split bundle URL
 * without `platform` asks for the running platform's bundle, so it takes that platform
 * and both forms share one entry. Another platform's URL stays a separate entry.
 */
export function getBundleCacheKey(bundleUrl: string): string {
  const withoutHash = bundleUrl.split('#', 1)[0] ?? bundleUrl;
  const queryIndex = withoutHash.indexOf('?');
  if (queryIndex < 0) {
    return withoutHash;
  }

  const base = withoutHash.slice(0, queryIndex);
  const params = [
    ...new URLSearchParams(withoutHash.slice(queryIndex + 1)).entries(),
  ].filter(([key]) => !VOLATILE_QUERY_KEYS.has(key.toLowerCase()));
  if (
    // Metro sets these on every bundle request, release split bundles included.
    params.some(([key]) => key === 'modulesOnly' || key === 'runModule') &&
    !params.some(([key]) => key === 'platform')
  ) {
    const platform = getRuntimePlatform();
    if (platform) params.push(['platform', platform]);
  }
  params.sort(([leftKey, leftValue], [rightKey, rightValue]) =>
    leftKey === rightKey
      ? leftValue.localeCompare(rightValue)
      : leftKey.localeCompare(rightKey)
  );
  const normalized = new URLSearchParams(params).toString();
  return normalized ? `${base}?${normalized}` : base;
}

/** Short deterministic suffix used to keep content variants in separate files. */
export function getBundleCacheVariant(bundleUrl: string): string | undefined {
  const key = getBundleCacheKey(bundleUrl);
  const queryIndex = key.indexOf('?');
  if (queryIndex < 0) {
    return undefined;
  }

  let hash = 0x811c9dc5;
  const query = key.slice(queryIndex + 1);
  for (let index = 0; index < query.length; index += 1) {
    hash ^= query.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
