import type { NativePublication } from './internal/native-publication';
/** Global type declarations for Zephyr Metro Plugin. */

import type { NativeBuildTarget } from 'zephyr-native-internal';

declare global {
  /** Module Federation manifest path populated by Metro bundling commands. */
  var __METRO_FEDERATION_MANIFEST_PATH: string | undefined;

  /**
   * Module Federation global config set by Metro bundler. Used by zephyrCommandWrapper to
   * access the MF configuration.
   */
  var __METRO_FEDERATION_CONFIG:
    | {
        name: string;
        filename?: string;
        remotes?: Record<string, string>;
        exposes?: Record<string, string>;
        shared?: Record<string, unknown>;
        shareStrategy?: string;
        /** Runtime plugin import paths after MF's option normalization. */
        plugins?: string[];
      }
    | undefined;

  /**
   * Application UID set by `withZephyr` once Metro's Babel transformer rewrites
   * `ZE_PUBLIC_*` reads. Read by zephyrCommandWrapper to warn when it is missing.
   */
  var __ZEPHYR_METRO_ENV_REWRITE__: string | undefined;

  /**
   * `runtimeManifest` selector set by `withZephyr`. Read by the publication command
   * wrapper, which resolves it and binds the result into the env runtime plugin.
   */
  var __ZEPHYR_METRO_RUNTIME_MANIFEST__: string | undefined;

  /**
   * The running `bundle-mf-host`/`bundle-mf-remote` command. Set by zephyrCommandWrapper
   * before it loads the Metro config and restored when the command ends. `withZephyr`
   * targets its `platform`; while it is unset, `withZephyr` without `target` does not
   * configure Zephyr.
   */
  var __ZEPHYR_METRO_BUNDLE_COMMAND__:
    | {
        platform: NativeBuildTarget;
        /** Set once `withZephyr` reported a `target` that differs from `platform`. */
        targetMismatchReported?: boolean;
        nativeRole?: 'shell' | 'remote';
        nativePublication?: NativePublication;
      }
    | undefined;

  /**
   * Platform the last `withZephyr` evaluation configured Metro for, or `null` when it ran
   * outside a Zephyr bundle command without `target`. Read by zephyrCommandWrapper to
   * reject a Metro config Node cached from an evaluation for another platform or from
   * before the command started.
   */
  var __ZEPHYR_METRO_CONFIGURED_TARGET__: NativeBuildTarget | null | undefined;
}

export {};
