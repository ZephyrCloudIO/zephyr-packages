import type { Configuration } from 'webpack';
import {
  assertZephyrBundlerBuildTarget,
  getGlobal,
  handleGlobalError,
  isZephyrDisabled,
  ze_log,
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
import type { ZephyrWebpackPluginOptions } from '../types';
import type { WebpackConfiguration } from '../types/missing-webpack-types';
import { ZeWebpackPlugin } from './ze-webpack-plugin';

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
  options: ZephyrWebpackPluginOptions | undefined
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

export function withZephyr(zephyrPluginOptions?: ZephyrWebpackPluginOptions) {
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
      return (await _zephyr_configuration(config, zephyrPluginOptions)) as T;
    }
    if (config.length === 0) {
      return config;
    }

    let pluginSnapshot: PluginSnapshot | undefined;
    let engine: ZephyrEngine | undefined;
    try {
      pluginSnapshot = snapshotPlugins(config);
      engine = await ZephyrEngine.create({
        builder: 'webpack',
        context: config[0]?.context,
        target,
      });
      applyBuildTarget(engine, target);
      const { coordinator, compilers } = coordinateXPackCompilers(engine, config, {
        snapshotType: zephyrPluginOptions?.snapshotType,
        entrypoint: zephyrPluginOptions?.entrypoint,
      });
      for (const [index, item] of config.entries()) {
        await _zephyr_configuration(item as WebpackConfiguration, {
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
  config: WebpackConfiguration,
  _zephyrOptions?: ZephyrWebpackPluginOptions
): Promise<Configuration> {
  let zephyr_engine: ZephyrEngine | undefined;
  try {
    const target = resolveBuildTarget(_zephyrOptions);
    // create instance of ZephyrEngine to track the application
    zephyr_engine =
      _zephyrOptions?.__engine ??
      (await ZephyrEngine.create({
        builder: 'webpack',
        context: config.context,
        target,
      }));

    // Remote resolution is target-sensitive, so the engine must be configured before
    // extracting and resolving Module Federation dependencies.
    applyBuildTarget(zephyr_engine, target);

    // Resolve dependencies and update the config
    const dependencyPairs = keepLocalDevRemotes(extractFederatedDependencyPairs(config), {
      devServer: isDevServer(),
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
    const mfConfig = makeCopyOfModuleFederationOptions(config);

    ze_log.mf(`with-zephyr.mfConfig: ${JSON.stringify(mfConfig, null, 2)}`);

    // inject the ZephyrWebpackPlugin
    (config.plugins ??= []).push(
      new ZeWebpackPlugin({
        zephyr_engine,
        mfConfig: mfConfig,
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
