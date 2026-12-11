import type { Configuration } from '@rspack/core';
import {
  collectZEPublicVars,
  handleGlobalError,
  isZephyrDisabled,
  ZeErrors,
  ZephyrEngine,
  ZephyrError,
  ze_log,
} from 'zephyr-agent';
import {
  assertNativeBuildTarget,
  type DownloadedRemote,
  downloadEmbeddedRemotes,
  resolveRuntimeManifestUrl,
  writeEmbeddedRemotesRuntimePlugin,
  writeNativeEnvRuntimePlugin,
} from 'zephyr-native-internal';
import {
  configureZephyrRuntimePlugin,
  disableZephyrForXpack,
  extractFederatedConfig,
  extractFederatedDependencyPairs,
  extractLibraryType,
  isModuleFederationPlugin,
  makeCopyOfModuleFederationOptions,
  mutWebpackFederatedRemotesConfig,
} from 'zephyr-xpack-internal';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import type { RepackEnv } from '../type/zephyr-internal-types';
import { verify_mf_fastly_config } from './utils/ze-util-verification';
import { ZeRepackPlugin, type ZephyrRepackOptions } from './ze-repack-plugin';
export function withZephyr(zephyrPluginOptions?: ZephyrRepackOptions): (
  // First return: A function taking a config function
  configFn: (env: RepackEnv) => Configuration
) => (
  // Second return: A function taking a config object
  config: RepackEnv
) => Promise<Configuration> {
  if (zephyrPluginOptions?.target !== undefined) {
    assertNativeBuildTarget(
      zephyrPluginOptions.target,
      'withZephyr({ target })',
      'repack'
    );
  }

  // RETURN 1: Function that takes the user's config function
  return (configFn: (env: RepackEnv) => Configuration) => {
    // RETURN 2: Function that takes the base config and returns the final webpack config
    return async (config: RepackEnv) => {
      // Extract environment from config
      const platform = config.platform;
      assertNativeBuildTarget(platform, 'Re.Pack config platform', 'repack');

      // Re-check at invocation time in case an untyped caller mutates the
      // options object after the wrapper is created.
      const target = zephyrPluginOptions?.target ?? platform;
      assertNativeBuildTarget(target, 'withZephyr({ target })', 'repack');

      // Generate user config by calling their function with env
      const userConfig = configFn({
        platform,
        mode: config.mode,
      });

      // Skip mode: build the user's own config without any Zephyr step or request.
      if (isZephyrDisabled()) {
        return disableZephyrForXpack(userConfig);
      }

      const updatedZephyrConfig = {
        ...zephyrPluginOptions,
        target,
      } satisfies ZephyrRepackOptions;

      ze_log.init('updatedZephyrConfig: ', updatedZephyrConfig);

      // Return the final processed configuration
      return _zephyr_configuration(userConfig, updatedZephyrConfig, config.mode);
    };
  };
}
async function _zephyr_configuration(
  config: Configuration,

  _zephyrOptions?: ZephyrRepackOptions,
  mode?: RepackEnv['mode']
): Promise<Configuration> {
  const target = _zephyrOptions?.target;
  // Keep unsupported targets out of the error handler below. The handler is
  // intentionally best-effort for ordinary configuration errors, while an
  // unsupported target must fail closed before an engine can be created.
  assertNativeBuildTarget(target, 'Re.Pack target', 'repack');

  let zephyr_engine: ZephyrEngine | undefined;
  try {
    // create instance of ZephyrEngine to track the application
    zephyr_engine = await ZephyrEngine.create({
      builder: 'repack',
      context: config.context,
    });
    ze_log.init('Configuring with Zephyr... \n config: ', config);

    zephyr_engine.env.target = target;

    const dependency_pairs = extractFederatedDependencyPairs(config);

    ze_log.init(
      'Resolving and building towards target by zephyr_engine.env.target: ',
      zephyr_engine.env.target
    );

    const resolved_dependency_pairs = await zephyr_engine.resolve_remote_dependencies(
      dependency_pairs,
      extractLibraryType(config.output?.library)
    );
    mutWebpackFederatedRemotesConfig(zephyr_engine, config, resolved_dependency_pairs);
    let embeddedRemotes: DownloadedRemote[] = [];
    const embed = zephyr_engine.zephyrConfig.embedRemotes;
    if (embed && mode !== 'production') {
      ze_log.init(`embedRemotes: skipped for ${mode ?? 'unknown'} builds`);
    } else if (embed) {
      assertRepackSupportsEmbeddedRemotes(config.context ?? process.cwd());
      embeddedRemotes = await downloadEmbeddedRemotes({
        declared: dependency_pairs.map((pair) => pair.name),
        resolved: resolved_dependency_pairs ?? [],
        exclude: embed.exclude,
        depth: embed.depth,
        bundler: 'repack',
      });
    }
    const embeddedRemotesPlugin =
      embed && embeddedRemotes.length > 0
        ? writeEmbeddedRemotesRuntimePlugin(
            path.join(config.context ?? process.cwd(), 'node_modules', '.zephyr-repack'),
            embeddedRemotes,
            'repack',
            embed.depth
          )
        : undefined;
    const runtimeManifest =
      _zephyrOptions?.runtimeManifest ?? zephyr_engine.zephyrConfig.runtimeManifest;
    const runtimeManifestUrl =
      runtimeManifest === undefined
        ? undefined
        : await resolveRuntimeManifestUrl(zephyr_engine, runtimeManifest);
    for (const plugin of config.plugins ?? []) {
      if (!isModuleFederationPlugin(plugin)) continue;
      const federatedConfig = extractFederatedConfig(plugin);
      const remotes = federatedConfig?.remotes;
      const remoteCount = Array.isArray(remotes)
        ? remotes.length
        : Object.keys(remotes ?? {}).length;
      if (remoteCount === 0) continue;
      if (runtimeManifestUrl !== undefined && !federatedConfig?.name) {
        throw new TypeError('runtimeManifest requires a Module Federation name');
      }
      const envRuntimePlugin = writeNativeEnvRuntimePlugin(
        path.join(config.context ?? process.cwd(), 'node_modules', '.zephyr-repack'),
        resolved_dependency_pairs,
        runtimeManifestUrl === undefined || !federatedConfig?.name
          ? undefined
          : {
              name: federatedConfig.name,
              applicationUid: zephyr_engine.application_uid,
              manifestUrl: runtimeManifestUrl,
            }
      );
      if (envRuntimePlugin) configureZephyrRuntimePlugin(plugin, envRuntimePlugin);
      if (embeddedRemotesPlugin) {
        configureZephyrRuntimePlugin(plugin, embeddedRemotesPlugin);
      }
    }

    // Rewrite ZE_PUBLIC_* reads before the JS transform rules so SWC/Babel and
    // Hermes only ever see runtime lookups scoped by this application's UID.
    config.module ??= {};
    config.module.rules ??= [];
    config.module.rules.unshift({
      test: /\.[cm]?[jt]sx?$/,
      exclude: /node_modules/,
      enforce: 'pre',
      use: [
        {
          loader: require.resolve('./env-native-loader.js'),
          options: {
            applicationUid: zephyr_engine.application_uid,
            buildEnv: collectZEPublicVars(process.env),
          },
        },
      ],
    });

    ze_log.remotes(
      'dependency resolution completed successfully...or at least trying to...'
    );

    const mf_configs = makeCopyOfModuleFederationOptions(config);
    // Verify Module Federation configuration's naming
    await verify_mf_fastly_config(mf_configs, zephyr_engine);

    ze_log.app('Application uid created...');
    config.plugins?.push(
      new ZeRepackPlugin({
        zephyr_engine,
        mfConfig: makeCopyOfModuleFederationOptions(config),
        target,
        hooks: _zephyrOptions?.hooks,
        embeddedRemotes,
      })
    );
  } catch (error) {
    if (zephyr_engine?.hasActiveBuild !== false) {
      await zephyr_engine?.build_failed(error);
    }
    // handleGlobalError only logs outside CI; an app without its embedded remotes must not build.
    if (ZephyrError.is(error, ZeErrors.ERR_EMBED_REMOTES)) throw error;
    handleGlobalError(error);
  }

  return config;
}

/**
 * ScriptManager hooks, which the embedded-remotes runtime plugin taps, start in Re.Pack
 * 5.1.
 */
function assertRepackSupportsEmbeddedRemotes(context: string): void {
  let found: string | undefined;
  try {
    const manifest: unknown = createRequire(path.join(context, 'package.json'))(
      '@callstack/repack/package.json'
    );
    const version = (manifest as { version?: unknown }).version;
    found = typeof version === 'string' ? version : undefined;
  } catch {
    found = undefined;
  }
  const [major = 0, minor = 0] = (found ?? '')
    .split('.')
    .map((part) => parseInt(part, 10));
  if (found === undefined || major < 5 || (major === 5 && minor < 1)) {
    throw new ZephyrError(ZeErrors.ERR_EMBED_REMOTES, {
      detail: `embedRemotes requires @callstack/repack 5.1 or newer (found ${found ?? 'none'})`,
    });
  }
}
