import type { ZephyrBuildTarget } from 'zephyr-edge-contract';
import { parseZeDependency } from '../lib/build-context/ze-util-parse-ze-dependencies';
import type { ZeResolvedDependency } from './resolve_remote_dependency';

/**
 * Describes a Zephyr label selector (tag/environment name) that the resolver answered
 * with a different entity, e.g. the app's default environment when no `DEMO` tag or
 * environment exists. Returns `undefined` when:
 *
 * - The selector was not written for Zephyr: neither declared in `zephyr:dependencies` nor
 *   `zephyr:`-prefixed. Plain Module Federation remotes (`name@http://…/remoteEntry.js`,
 *   bare names) rely on that same default fallback, so it is no surprise there.
 * - The selector is `*` or `workspace:`, whose default-environment fallback is intended.
 * - The resolver reports no `entity_name`: semver selectors resolve to versions
 *   (`entity_name: null`), and older resolver APIs do not send it.
 * - The label matched.
 */
export function describeLabelFallback(params: {
  dependency: string;
  selector: string;
  /** Whether `selector` comes from a `zephyr:dependencies` entry. */
  declared: boolean;
  target: ZephyrBuildTarget;
  resolved: Pick<ZeResolvedDependency, 'entity_type' | 'entity_name'>;
}): string | undefined {
  const { dependency, selector, declared, target, resolved } = params;
  if (!declared && !selector.startsWith('zephyr:')) return undefined;
  // Selectors may still carry the `zephyr:app@label` prefix; the resolver strips it too.
  const label = parseZeDependency(dependency, selector).version;
  if (label === '*' || label.startsWith('workspace:')) return undefined;
  if (!resolved.entity_name || resolved.entity_name === label) return undefined;

  const matched = `${resolved.entity_type ?? 'entity'} "${resolved.entity_name}"`;
  return (
    `Remote dependency "${dependency}" requested "${label}" for target "${target}", ` +
    `but no tag or environment named "${label}" matched; it resolved to ${matched} instead. ` +
    `This build uses that ${resolved.entity_type ?? 'entity'}'s URL. ` +
    `Create the "${label}" tag or environment for "${target}" and rebuild, or fix the selector.`
  );
}
