import type { InputOptions, NormalizedOutputOptions, OutputBundle } from 'rolldown';
import {
  createZephyrDisabledBuildHooks,
  handleGlobalError,
  isZephyrDisabled,
  zeBuildDashData,
  ZephyrEngine,
  assertZephyrBundlerBuildTarget,
  type ZephyrBuildHooks,
  type ZephyrBundlerBuildTarget,
} from 'zephyr-agent';
import type {
  ZephyrBuildStats,
  ZephyrLegacyModuleFederationConfig,
  ZephyrModuleFederationBuildMetadata,
  ZephyrModuleFederationConfig,
} from 'zephyr-edge-contract';
import { cwd } from 'node:process';
import { getAssetsMap } from './internal/get-assets-map';

const getInputFolder = (options: InputOptions): string => {
  if (typeof options.input === 'string') return options.input;
  if (Array.isArray(options.input)) return options.input[0];
  if (typeof options.input === 'object') return Object.values(options.input)[0];
  return cwd();
};

export interface ZephyrRolldownPluginOptions {
  /** Zephyr build target: `web`, `ios` or `android`. */
  target?: ZephyrBundlerBuildTarget;
  hooks?: ZephyrBuildHooks;
  /** Every independently published Module Federation container in the snapshot. */
  mfConfigs?: ZephyrModuleFederationConfig[];
  /** Build-stat metadata paired with every entry in `mfConfigs`. */
  federation?: ZephyrModuleFederationBuildMetadata[];
}

function getLegacyModuleFederationConfig(
  mfConfigs: readonly ZephyrModuleFederationConfig[] | undefined
): ZephyrLegacyModuleFederationConfig | undefined {
  const config = mfConfigs?.length === 1 ? mfConfigs[0] : undefined;
  if (
    !config ||
    typeof config.name !== 'string' ||
    !config.name.trim() ||
    typeof config.filename !== 'string' ||
    !config.filename.trim()
  ) {
    return undefined;
  }
  return config as ZephyrLegacyModuleFederationConfig;
}

function attachFederationBuildStats(
  buildStats: ZephyrBuildStats,
  federation: ZephyrModuleFederationBuildMetadata[] | undefined
): ZephyrBuildStats {
  if (federation === undefined) {
    return buildStats;
  }

  // The singular dashboard fields are meaningful only for one container. Clear them
  // for zero/multiple entries rather than exposing an arbitrary first target.
  const singleton = federation.length === 1 ? federation[0] : undefined;
  return {
    ...buildStats,
    federation,
    remote: singleton?.remote,
    mf_manifest: singleton?.mf_manifest,
    library_type: singleton?.library_type,
    exposes: singleton?.exposes,
    shared: singleton?.shared,
  };
}

export function withZephyr(options: ZephyrRolldownPluginOptions = {}) {
  if (options.target !== undefined) {
    assertZephyrBundlerBuildTarget(options.target, 'withZephyr({ target })');
  }
  // Skip mode: build the bundle without an engine, a token, git information or a request.
  if (isZephyrDisabled()) {
    return { name: 'with-zephyr-disabled', ...createZephyrDisabledBuildHooks() };
  }
  const { zephyr_engine_defer, zephyr_defer_create } = ZephyrEngine.defer_create();
  const hooks = options?.hooks;
  const target = options.target;
  const { mfConfigs, federation } = options;
  const mfConfig = getLegacyModuleFederationConfig(mfConfigs);

  return {
    name: 'with-zephyr',
    buildStart: async (inputOptions: InputOptions) => {
      const path_to_execution_dir = getInputFolder(inputOptions);
      zephyr_defer_create({
        builder: 'rolldown',
        context: path_to_execution_dir,
        target,
      });
    },
    buildEnd: async (error?: Error) => {
      if (!error) return;
      try {
        const zephyr_engine = await zephyr_engine_defer;
        if (zephyr_engine.hasActiveBuild !== false) {
          await zephyr_engine.build_failed(error);
        }
      } catch (engineError: unknown) {
        handleGlobalError(engineError);
      }
    },
    writeBundle: async (_options: NormalizedOutputOptions, bundle: OutputBundle) => {
      let zephyr_engine: ZephyrEngine | undefined;
      let buildInProgress = false;
      try {
        zephyr_engine = await zephyr_engine_defer;
        // create() has already allocated generation zero.
        buildInProgress = true;

        zephyr_engine.buildProperties.baseHref = _options.dir;

        // Start a new build
        await zephyr_engine.start_new_build();

        // Upload assets and finish the build
        await zephyr_engine.upload_assets({
          assetsMap: getAssetsMap(bundle),
          buildStats: attachFederationBuildStats(
            await zeBuildDashData(zephyr_engine),
            federation
          ),
          ...(mfConfig ? { mfConfig } : {}),
          ...(mfConfigs ? { mfConfigs } : {}),
          hooks,
        });

        // build_finished owns cleanup even when its logger fails.
        buildInProgress = false;
        await zephyr_engine.build_finished();
      } catch (error) {
        if (buildInProgress && zephyr_engine?.hasActiveBuild !== false) {
          buildInProgress = false;
          await zephyr_engine?.build_failed(error);
        }
        handleGlobalError(error);
      } finally {
        if (buildInProgress && zephyr_engine?.hasActiveBuild !== false) {
          zephyr_engine?.build_failed();
        }
      }
    },
  };
}
