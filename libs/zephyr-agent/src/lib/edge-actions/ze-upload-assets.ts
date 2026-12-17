import {
  forEachLimit,
  type ZeBuildAsset,
  type ZeBuildAssetsMap,
  type ZeUploadAssetsOptions,
} from 'zephyr-edge-contract';
import type { ZephyrEngine } from '../../zephyr-engine';
import { get_missing_assets } from '../edge-hash-list/get-missing-assets';
import {
  assetsUploadDoneData,
  assetsUploadEmptyData,
  warnOversizedFile,
} from './upload-log-data';
import { getApplicationHashList } from '../edge-requests/get-application-hash-list';
import { uploadFile } from '../http/upload-file';
import { ze_log } from '../logging';
import { white, whiteBright } from '../logging/picocolor';
import type {
  EnvironmentConfig,
  ZeApplicationConfig,
} from '../node-persist/upload-provider-options';

const MAX_MATCH_SIZE = 6;
const MAX_ENVIRONMENT_CONCURRENCY = 3;

/** Returns the hashes the primary edge explicitly declined to store. */
export async function zeUploadAssets(
  zephyr_engine: ZephyrEngine,
  { missingAssets, assetsMap }: ZeUploadAssetsOptions,
  bucketSkips?: ReadonlySet<string>
): Promise<Set<string>> {
  const skippedHashes = new Set(bucketSkips);
  const count = Object.keys(assetsMap).length;
  const logger = await zephyr_engine.logger;
  const appConfig = await zephyr_engine.application_configuration;

  const envs = appConfig.ENVIRONMENTS;
  if (envs != null) {
    await forEachLimit<void>(
      Object.entries(envs)
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        .filter(([_, envCfg]) => envCfg.edgeUrl !== appConfig.EDGE_URL)
        .map(
          ([env, envCfg]) =>
            () =>
              zeUploadAssetsForEnv(env, envCfg, appConfig, assetsMap)
        ),
      MAX_ENVIRONMENT_CONCURRENCY
    );
  }

  if (missingAssets.length === 0 && skippedHashes.size === 0) {
    logger({
      level: 'info',
      action: 'snapshot:assets:upload:empty',
      data: assetsUploadEmptyData(assetsMap),
      message: `No assets to upload, ${white('skipping')}...`,
    });

    return skippedHashes;
  }

  const start = Date.now();
  let totalSize = 0;
  let totalBytes = 0;

  await forEachLimit<void>(
    missingAssets.map((asset) => () => upload_missing_asset(asset)),
    MAX_MATCH_SIZE
  );

  const durationMs = Date.now() - start;
  const uploaded = missingAssets.filter((asset) => !skippedHashes.has(asset.hash));
  logger({
    level: 'info',
    action: 'snapshot:assets:upload:done',
    data: assetsUploadDoneData({
      missingAssets: uploaded,
      skippedCount: skippedHashes.size,
      assetsMap,
      bytes: totalBytes,
      durationMs,
    }),
    message: white(
      `(${whiteBright(
        uploaded.length.toString()
      )}/${white(count.toString())} assets uploaded in ${whiteBright(durationMs.toString())}ms, ${whiteBright(totalSize.toFixed(2))}kb)`
    ),
  });

  return skippedHashes;

  async function uploadToTarget(
    asset: ZeBuildAsset,
    config: ZeApplicationConfig,
    env?: string
  ) {
    const skipped = await uploadFile(
      { hash: asset.hash, asset: assetsMap[asset.hash] },
      config
    );
    if (!skipped) return true;

    warnOversizedFile(logger, asset, skipped, config.PLATFORM, env);
    return false;
  }

  async function upload_missing_asset(asset: ZeBuildAsset): Promise<void> {
    const start = Date.now();
    const assetWithBuffer = assetsMap[asset.hash];
    const assetSize = assetWithBuffer?.buffer?.length / 1024;

    if (!(await uploadToTarget(asset, appConfig))) {
      skippedHashes.add(asset.hash);
      return;
    }

    const fileUploaded = Date.now() - start;

    totalSize += assetSize;
    totalBytes += assetWithBuffer?.buffer?.length ?? 0;

    ze_log.upload(
      `file ${asset.path} uploaded in ${fileUploaded}ms (${assetSize.toFixed(2)}kb)`
    );
  }

  async function zeUploadAssetsForEnv(
    env: string,
    envCfg: EnvironmentConfig,
    appConfig: ZeApplicationConfig,
    assetsMap: ZeBuildAssetsMap
  ) {
    const hash_set = await getApplicationHashList({
      application_uid: zephyr_engine.application_uid,
      edge_url: envCfg.edgeUrl,
      jwt: appConfig.jwt,
    });
    const missingAssets = get_missing_assets({
      assetsMap,
      hash_set: { hash_set: new Set(hash_set.hashes) },
    });
    if (missingAssets.length === 0) {
      return;
    }
    let totalSize = 0;
    await forEachLimit<void>(
      missingAssets.map((asset) => async () => {
        ze_log.upload(`Uploading file ${asset.path} to env: ${whiteBright(env)}`);
        const start = Date.now();
        const assetWithBuffer = assetsMap[asset.hash];
        const assetSize = assetWithBuffer?.buffer?.length / 1024;

        const target = { ...appConfig, EDGE_URL: envCfg.edgeUrl, PLATFORM: envCfg.type };
        if (!(await uploadToTarget(asset, target, env))) return;

        const fileUploaded = Date.now() - start;

        totalSize += assetSize;

        ze_log.upload(
          `file ${asset.path} uploaded in ${fileUploaded}ms (${assetSize.toFixed(2)}kb) for env: ${whiteBright(env)}`
        );
      }),
      MAX_MATCH_SIZE
    );
    ze_log.upload(
      `Total size uploaded for env: ${whiteBright(env)}: ${totalSize.toFixed(2)}kb`
    );
  }
}
