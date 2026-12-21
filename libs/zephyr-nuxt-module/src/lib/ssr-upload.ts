import {
  buildAssetsMap,
  handleGlobalError,
  readDirRecursiveWithContents,
  ZeErrors,
  ZephyrError,
  zeBuildDashData,
  ze_log,
  type ZephyrEngine,
} from 'zephyr-agent';
import type { ZephyrLegacyModuleFederationConfig } from 'zephyr-edge-contract';
import { resolve } from 'node:path';
import { normalizePath, resolveDir, resolveEntrypoint, resolveOutputDir } from './paths';
import type { NitroLike, NuxtLike, SnapshotType, ZephyrNuxtOptions } from './types';

interface UploadContext {
  nuxt: NuxtLike;
  options: ZephyrNuxtOptions;
  zephyrEngineDefer: Promise<ZephyrEngine>;
  initEngine: () => void;
}

interface NitroOutput {
  dir?: string;
  publicDir?: string;
}

export interface AssetSource {
  dir: string;
  prefix?: string;
}

/**
 * Keep the legacy snapshot field only for its unambiguous, complete shape. The complete
 * `mfConfigs` array remains the source of truth for multi-container publications.
 */
function getLegacyModuleFederationConfig(
  mfConfigs: ZephyrNuxtOptions['mfConfigs']
): ZephyrLegacyModuleFederationConfig | undefined {
  const config = mfConfigs?.length === 1 ? mfConfigs[0] : undefined;
  if (!config || !nonEmptyString(config.name) || !nonEmptyString(config.filename)) {
    return undefined;
  }

  return config as ZephyrLegacyModuleFederationConfig;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

function getNitroOutput(nitro?: NitroLike, nuxt?: NuxtLike): NitroOutput | undefined {
  return nitro?.options?.output ?? nuxt?.options?.nitro?.output;
}

function normalizeDirPath(dir: string): string {
  return normalizePath(resolve(dir)).replace(/\/+$/, '');
}

function isSubPath(parent: string, child: string): boolean {
  const normalizedParent = normalizeDirPath(parent);
  const normalizedChild = normalizeDirPath(child);
  return (
    normalizedChild === normalizedParent ||
    normalizedChild.startsWith(`${normalizedParent}/`)
  );
}

function toAssetPath(prefix: string | undefined, relativePath: string): string {
  const normalizedPath = normalizePath(relativePath);
  const prefixedPath = prefix ? `${prefix}/${normalizedPath}` : normalizedPath;
  return prefixedPath.replace(/^\/+/, '');
}

export function resolveAssetSources(
  snapshotType: SnapshotType,
  outputDir: string,
  publicDir?: string
): AssetSource[] {
  if (snapshotType === 'csr') {
    return [{ dir: publicDir ?? outputDir }];
  }

  const sources: AssetSource[] = [{ dir: outputDir }];
  if (!publicDir) {
    return sources;
  }

  if (isSubPath(outputDir, publicDir)) {
    return sources;
  }

  sources.push({
    dir: publicDir,
    prefix: 'public',
  });

  return sources;
}

async function loadAssetsFromSources(
  sources: AssetSource[]
): Promise<Record<string, Buffer>> {
  const assets: Record<string, Buffer> = {};

  for (const source of sources) {
    const files = await readDirRecursiveWithContents(source.dir);
    for (const file of files) {
      const assetPath = toAssetPath(source.prefix, file.relativePath);
      if (Object.prototype.hasOwnProperty.call(assets, assetPath)) {
        throw new ZephyrError(ZeErrors.ERR_DEPLOY_LOCAL_BUILD, {
          message:
            `Nuxt emitted conflicting assets for snapshot path "${assetPath}" from ` +
            `"${source.dir}". Configure one canonical output root.`,
        });
      }
      assets[assetPath] = file.content;
    }
  }

  return assets;
}

export function createUploadRunner({
  nuxt,
  options,
  zephyrEngineDefer,
  initEngine,
}: UploadContext) {
  let uploadCompleted = false;
  let uploadInProgress = false;

  return async (nitro?: NitroLike) => {
    if (uploadCompleted || uploadInProgress) return;
    uploadInProgress = true;
    initEngine();
    let zephyr_engine: ZephyrEngine | undefined;
    let buildInProgress = false;

    try {
      zephyr_engine = await zephyrEngineDefer;
      // ZephyrEngine.create starts generation zero before resolving this deferred.
      // The call is idempotent for that first attempt and allocates fresh state after a
      // failed close-hook attempt is retried.
      buildInProgress = true;
      await zephyr_engine.start_new_build();
      ze_log.upload('Nuxt build done. Preparing Zephyr upload...');

      const nitroOutput = getNitroOutput(nitro, nuxt);
      const outputDir = resolveOutputDir(
        nuxt.options.rootDir,
        options.outputDir,
        nitroOutput?.dir
      );

      const publicDir = options.outputDir
        ? undefined
        : resolveDir(nuxt.options.rootDir, nitroOutput?.publicDir);

      let entrypoint = await resolveEntrypoint(outputDir, options.entrypoint);
      const snapshotType: SnapshotType =
        options.snapshotType ?? (entrypoint ? 'ssr' : 'csr');

      if (snapshotType === 'ssr' && !entrypoint) {
        ze_log.upload('SSR snapshot requested but no entrypoint found.');
        return;
      }

      if (snapshotType === 'csr') {
        entrypoint = undefined;
      }

      const assetSources = resolveAssetSources(snapshotType, outputDir, publicDir);
      const assetSourcesLog = assetSources
        .map((source) => (source.prefix ? `${source.dir}=>${source.prefix}` : source.dir))
        .join(', ');
      ze_log.upload(
        `Zephyr upload starting. snapshotType=${snapshotType} output=${assetSourcesLog}`
      );
      if (entrypoint) {
        ze_log.upload(`Zephyr entrypoint: ${entrypoint}`);
      }

      zephyr_engine.env.ssr = snapshotType === 'ssr';
      zephyr_engine.buildProperties.output = outputDir;

      const baseHref = nuxt.options.app?.baseURL;
      if (baseHref) {
        zephyr_engine.buildProperties.baseHref = baseHref;
      }

      const assets = await loadAssetsFromSources(assetSources);
      if (!Object.keys(assets).length) {
        ze_log.upload(`No build output found in ${assetSourcesLog}`);
        return;
      }

      const assetsMap = buildAssetsMap(
        assets,
        (asset) => asset,
        () => 'buffer'
      );

      const buildStats = await zeBuildDashData(zephyr_engine);
      const mfConfig = getLegacyModuleFederationConfig(options.mfConfigs);
      await zephyr_engine.upload_assets({
        assetsMap,
        buildStats:
          options.federation === undefined
            ? buildStats
            : { ...buildStats, federation: options.federation },
        ...(mfConfig === undefined ? {} : { mfConfig }),
        ...(options.mfConfigs === undefined ? {} : { mfConfigs: options.mfConfigs }),
        snapshotType,
        entrypoint,
        hooks: options.hooks,
      });

      buildInProgress = false;
      await zephyr_engine.build_finished();
      uploadCompleted = true;
      ze_log.upload('Zephyr upload complete.');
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
      uploadInProgress = false;
    }
  };
}
