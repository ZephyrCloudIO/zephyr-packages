import type { ResolvedZephyrConfig } from 'zephyr-agent';
import type { ZephyrNativeConfig } from 'zephyr-native-internal';

/** Contents of zephyr.config.* for an app built with zephyr-metro-plugin. */
export interface ZephyrMetroConfig extends ZephyrNativeConfig {
  /** Opt-in Expo shell identity or independently published Metro remote. */
  nativeRuntime?: NonNullable<ResolvedZephyrConfig['nativeRuntime']>;
}
