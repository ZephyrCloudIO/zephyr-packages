import { withZephyrVinext } from './lib/vite-plugin-vinext-zephyr';

export {
  withZephyrVinext,
  withZephyrVinext as withZephyr,
  type VinextZephyrOptions,
} from './lib/vite-plugin-vinext-zephyr';
export type { ZephyrBuildHooks, DeploymentInfo } from 'zephyr-agent';

// zephyr.config.* types
export type { ZephyrConfig } from 'zephyr-agent';

export default withZephyrVinext;
