import type { ZeDependencyPair } from 'zephyr-agent';

const URL_HOSTS = /https?:\/\/(\[[^\]]+\]|[^/:?#"'`\s]+)/gi;
const LOOPBACK_HOST =
  /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])$/i;

/** The dev servers set these variables before they load the config file. */
export function isDevServer(env: NodeJS.ProcessEnv = process.env): boolean {
  // Rspack 2 sets RSPACK_SERVE. webpack, Rspack 1 and Nx set WEBPACK_SERVE.
  return Boolean(env['RSPACK_SERVE'] || env['WEBPACK_SERVE']);
}

/** True when each URL of a remote declaration points to this computer. */
function isLocalRemote(version: string): boolean {
  const hosts = [...version.matchAll(URL_HOSTS)].map((match) => match[1] ?? '');
  return hosts.length > 0 && hosts.every((host) => LOOPBACK_HOST.test(host));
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
