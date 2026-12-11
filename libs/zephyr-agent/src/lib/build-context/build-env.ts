import { ZE_ENV, type ZephyrBuildTarget } from 'zephyr-edge-contract';
import { applyTargetPlaceholder } from './ze-util-parse-ze-dependencies';
import type { ResolvedZephyrConfig } from './zephyr-config';

/** Where a build's Build Env came from. */
export type BuildEnvSource = 'ZE_ENV' | 'zephyr.config';

export interface BuildEnv {
  /** The Build Env a tag's Build Env condition matches the build against. */
  name: string;
  source: BuildEnvSource;
}

/**
 * The Build Env of a build: the label a tag's Build Env condition matches, not the name
 * of an application environment. A non-empty `ZE_ENV` wins and is used as set, so CI can
 * override a single run. Otherwise the config `buildEnv` applies, with `${target}`
 * replaced by the build target. With neither, the build has no Build Env.
 */
export function resolveBuildEnv(
  config: Pick<ResolvedZephyrConfig, 'buildEnv'>,
  target: ZephyrBuildTarget
): BuildEnv | undefined {
  const fromProcess = ZE_ENV();
  if (fromProcess?.trim()) {
    return { name: fromProcess, source: 'ZE_ENV' };
  }
  if (config.buildEnv) {
    return {
      name: applyTargetPlaceholder(config.buildEnv, target),
      source: 'zephyr.config',
    };
  }
  return undefined;
}
