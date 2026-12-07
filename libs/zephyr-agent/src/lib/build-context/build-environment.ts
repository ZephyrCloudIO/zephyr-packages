import { ZE_ENV, type ZephyrBuildTarget } from 'zephyr-edge-contract';
import { applyTargetPlaceholder } from './ze-util-parse-ze-dependencies';
import type { ResolvedZephyrConfig } from './zephyr-config';

/** Where a build's environment came from. */
export type BuildEnvironmentSource = 'ZE_ENV' | 'zephyr.config';

export interface BuildEnvironment {
  /** The environment tag conditions match the build against. */
  name: string;
  source: BuildEnvironmentSource;
}

/**
 * The environment a build is labeled for. A non-empty `ZE_ENV` wins and is used as set,
 * so CI can override a single run. Otherwise the config `environment` applies, with
 * `${target}` replaced by the build target. With neither, the build has no environment.
 */
export function resolveBuildEnvironment(
  config: Pick<ResolvedZephyrConfig, 'environment'>,
  target: ZephyrBuildTarget
): BuildEnvironment | undefined {
  const fromProcess = ZE_ENV();
  if (fromProcess?.trim()) {
    return { name: fromProcess, source: 'ZE_ENV' };
  }
  if (config.environment) {
    return {
      name: applyTargetPlaceholder(config.environment, target),
      source: 'zephyr.config',
    };
  }
  return undefined;
}
