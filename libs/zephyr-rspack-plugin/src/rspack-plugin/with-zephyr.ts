import type { Configuration as RspackConfiguration } from '@rspack/core';
import {
  assertZephyrBundlerBuildTarget,
  getGlobal,
  handleGlobalError,
  isZephyrDisabled,
  ZephyrEngine,
  type ZephyrBuildTarget,
  type ZephyrBundlerBuildTarget,
  type ZeResolvedDependency,
} from 'zephyr-agent';
import {
  disableZephyrForXpack,
  extractFederatedDependencyPairs,
  extractLibraryType,
  isDevServer,
  keepLocalDevRemotes,
  coordinateXPackCompilers,
  restorePlugins,
  snapshotPlugins,
  type PluginSnapshot,
  makeCopyOfModuleFederationOptions,
  mutWebpackFederatedRemotesConfig,
} from 'zephyr-xpack-internal';
import type { ZephyrRspackPluginOptions } from '../types';
import { ZeRspackPlugin } from './ze-rspack-plugin';

export type Configuration = RspackConfiguration;

function mergeResolvedDependencies(
  previous: readonly ZeResolvedDependency[],
  current: readonly ZeResolvedDependency[]
): ZeResolvedDependency[] {
  const merged = new Map<string, ZeResolvedDependency>();
  for (const dependency of [...previous, ...current]) {
    merged.set(`${dependency.application_uid}\0${dependency.name}`, dependency);
  }
  return [...merged.values()];
}

function resolveBuildTarget(
  options: ZephyrRspackPluginOptions | undefined
): ZephyrBundlerBuildTarget | undefined {
  const target = options?.target;
  if (target !== undefined) {
    assertZephyrBundlerBuildTarget(target, 'withZephyr({ target })');
  }
  return target;
}

function applyBuildTarget(
  engine: ZephyrEngine,
  target: ZephyrBuildTarget | undefined
): void {
  if (target !== undefined) {
    engine.env.target = target;
  }
}

export function withZephyr(
  zephyrPluginOptions?: ZephyrRspackPluginOptions
): <T extends Configuration | Configuration[]>(config: T) => Promise<T> {
  const target = resolveBuildTarget(zephyrPluginOptions);
  return async <T extends Configuration | Configuration[]>(config: T): Promise<T> => {
    // Skip Zephyr execution during Nx graph calculation
    // Nx sets global.NX_GRAPH_CREATION = true during graph creation
    if (getGlobal().NX_GRAPH_CREATION) {
      return config;
    }
    // Skip mode: build the bundle without any Zephyr step or network request.
    if (isZephyrDisabled()) {
      return disableZephyrForXpack(config);
    }
    if (!Array.isArray(config)) {
      return (await _zephyr_configuration(config, {
        ...zephyrPluginOptions,
        target,
      })) as T;
    }
    if (config.length === 0) {
      return config;
    }

    let pluginSnapshot: PluginSnapshot | undefined;
    let engine: ZephyrEngine | undefined;
    try {
      pluginSnapshot = snapshotPlugins(config);
      engine = await ZephyrEngine.create({
        builder: 'rspack',
        context: config[0]?.context,
        target,
      });
      applyBuildTarget(engine, target);
      const { coordinator, compilers } = coordinateXPackCompilers(engine, config, {
        snapshotType: zephyrPluginOptions?.snapshotType,
        entrypoint: zephyrPluginOptions?.entrypoint,
      });
      for (const [index, item] of config.entries()) {
        await _zephyr_configuration(item, {
          ...zephyrPluginOptions,
          target,
          __engine: engine,
          __coordinator: coordinator,
          __participant: compilers[index]?.participant,
          __assetPrefix: compilers[index]?.assetPrefix,
        });
      }
    } catch (error: unknown) {
      // A half-configured compiler array would wait for compilers that never report.
      if (pluginSnapshot) restorePlugins(config, pluginSnapshot);
      if (engine?.hasActiveBuild) await engine.build_failed(error);
      handleGlobalError(error, { failBuild: zephyrPluginOptions?.failBuild });
    }
    return config;
  };
}

async function _zephyr_configuration(
  config: Configuration,
  _zephyrOptions?: ZephyrRspackPluginOptions
): Promise<Configuration> {
  let zephyr_engine: ZephyrEngine | undefined;
  try {
    const target = resolveBuildTarget(_zephyrOptions);
    // create instance of ZephyrEngine to track the application
    zephyr_engine =
      _zephyrOptions?.__engine ??
      (await ZephyrEngine.create({
        builder: 'rspack',
        context: config.context,
        target,
      }));

    // Remote resolution is target-sensitive, so set this before extracting/resolving
    // federation dependencies.
    applyBuildTarget(zephyr_engine, target);

    // Resolve dependencies and update the config
    const dependencyPairs = keepLocalDevRemotes(extractFederatedDependencyPairs(config), {
      devServer: _zephyrOptions?.__devServer ?? isDevServer(),
      declared: zephyr_engine.npmProperties.zephyrDependencies,
    });
    const previousDependencies = zephyr_engine.federated_dependencies ?? [];
    const resolved_dependency_pairs = await zephyr_engine.resolve_remote_dependencies(
      dependencyPairs,
      extractLibraryType(config.output?.library),
      { failBuild: _zephyrOptions?.failBuild }
    );
    zephyr_engine.federated_dependencies = mergeResolvedDependencies(
      previousDependencies,
      resolved_dependency_pairs ?? []
    );

    mutWebpackFederatedRemotesConfig(zephyr_engine, config, resolved_dependency_pairs);
    // inject the ZephyrRspackPlugin
    (config.plugins ??= []).push(
      new ZeRspackPlugin({
        zephyr_engine,
        mfConfig: makeCopyOfModuleFederationOptions(config),
        wait_for_index_html: _zephyrOptions?.wait_for_index_html,
        hooks: _zephyrOptions?.hooks,
        failBuild: _zephyrOptions?.failBuild,
        coordinator: _zephyrOptions?.__coordinator,
        participant: _zephyrOptions?.__participant,
        assetPrefix: _zephyrOptions?.__assetPrefix,
      })
    );
  } catch (error) {
    if (_zephyrOptions?.__coordinator) {
      throw error;
    }
    if (zephyr_engine?.hasActiveBuild !== false) {
      await zephyr_engine?.build_failed(error);
    }
    handleGlobalError(error, { failBuild: _zephyrOptions?.failBuild });
  }

  return config;
}
