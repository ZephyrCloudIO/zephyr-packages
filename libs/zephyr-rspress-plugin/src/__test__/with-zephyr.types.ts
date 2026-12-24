// `pnpm typecheck` compiles this file. The build and the test run do not use it.
// The overloads of `defineConfig` prevent TypeScript from inferring a config type for
// `withZephyr()`, so the plugin that it returns must fit the Rspress plugin type.
import { defineConfig, type UserConfig } from '@rspress/core';
import type { RspressPlugin } from '../types';
import { withZephyr } from '../with-zephyr';

export const syncConfig = defineConfig({ plugins: [withZephyr()] });
export const asyncConfig = defineConfig(async () => ({ plugins: [withZephyr()] }));

// An explicit config type and the exported plugin type must continue to work.
export const explicitConfig = defineConfig({ plugins: [withZephyr<UserConfig>()] });
export const defaultPlugin: RspressPlugin = withZephyr();
export const typedPlugin: RspressPlugin<UserConfig> = withZephyr();
