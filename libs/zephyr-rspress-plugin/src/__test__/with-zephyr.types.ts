// `pnpm typecheck` compiles this file. The build and the test run do not use it.
// The overloads of `defineConfig` prevent TypeScript from inferring the config type of
// `withZephyr()`, so its default config type must fit the Rspress config.
import { defineConfig } from '@rspress/core';
import { withZephyr } from '../with-zephyr';

export const syncConfig = defineConfig({ plugins: [withZephyr()] });
export const asyncConfig = defineConfig(async () => ({ plugins: [withZephyr()] }));
