import { withZephyr } from './lib/astro-integration-zephyr';
export { withZephyr };
export type { ZephyrAstroOptions } from './lib/astro-integration-zephyr';
export type { ZephyrBuildHooks, DeploymentInfo } from 'zephyr-agent';

// zephyr.config.* types
export type { ZephyrConfig } from 'zephyr-agent';

export default withZephyr;
