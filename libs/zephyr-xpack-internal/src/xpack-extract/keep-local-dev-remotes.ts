import type { ZeDependencyPair } from 'zephyr-agent';

// A remote is declared as "url" or "container@url".
const REMOTE_URL = /^(?:[^:?#]*@)?(https?:\/\/\S+)$/i;
const LOOPBACK_HOST =
  /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])$/i;

/** The dev servers set these variables before they load the config file. */
export function isDevServer(env: NodeJS.ProcessEnv = process.env): boolean {
  // Rspack 2 sets RSPACK_SERVE. webpack, Rspack 1 and Nx set WEBPACK_SERVE.
  return Boolean(env['RSPACK_SERVE'] || env['WEBPACK_SERVE']);
}

/** Reads the endpoints of a remote. Extraction serializes an object or array to JSON. */
function declaredEndpoints(version: string): string[] {
  if (!/^[[{]/.test(version)) return [version];
  const remote = JSON.parse(version) as string[] | { external?: string | string[] };
  return Array.isArray(remote) ? remote : [remote.external ?? []].flat();
}

function isLocalEndpoint(endpoint: string): boolean {
  const url = REMOTE_URL.exec(endpoint)?.[1];
  return !!url && URL.canParse(url) && LOOPBACK_HOST.test(new URL(url).hostname);
}

/** True when each endpoint of a remote declaration is on this computer. */
function isLocalRemote(version: string): boolean {
  const endpoints = declaredEndpoints(version);
  return endpoints.length > 0 && endpoints.every(isLocalEndpoint);
}

/**
 * Removes the remotes that a dev server must load from their local dev servers.
 *
 * Zephyr resolves a remote by its import name. If an application has that name, Zephyr
 * replaces the local URL with a deployment, and local changes do not show. A build still
 * resolves these remotes. A remote in `zephyr:dependencies` or `remoteDependencies` is an
 * explicit request for a deployment, so it is resolved in development too.
 */
export function keepLocalDevRemotes(
  pairs: ZeDependencyPair[],
  options: { devServer: boolean; declared?: Record<string, unknown> }
): ZeDependencyPair[] {
  if (!options.devServer) return pairs;
  const declared = new Set(Object.keys(options.declared ?? {}));
  return pairs.filter((dep) => declared.has(dep.name) || !isLocalRemote(dep.version));
}
