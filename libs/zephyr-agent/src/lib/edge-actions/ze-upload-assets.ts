import {
  forEachLimit,
  type ZeBuildAsset,
  type ZeUploadAssetsOptions,
} from 'zephyr-edge-contract';
import type { ZephyrEngine } from '../../zephyr-engine';
import { get_missing_assets } from '../edge-hash-list/get-missing-assets';
import {
  assetsUploadDoneData,
  assetsUploadEmptyData,
  warnOversizedFile,
  type UploadedAsset,
} from './upload-log-data';
import { getApplicationHashList } from '../edge-requests/get-application-hash-list';
import { createBucket, uploadAwsFile } from '../http/upload-aws-file';
import { uploadFile } from '../http/upload-file';
import { additionalUploadTargets } from '../http/upload-targets';
import { ze_log } from '../logging';
import { white, whiteBright } from '../logging/picocolor';
import type { ZeApplicationConfig } from '../node-persist/upload-provider-options';

const MAX_MATCH_SIZE = 6;
const MAX_ENVIRONMENT_CONCURRENCY = 3;

export interface UploadAssetsOptions extends ZeUploadAssetsOptions {
  skippedHashes?: ReadonlySet<string>;
  bucketUploads?: readonly UploadedAsset[];
  startedAt?: number;
}

/** Returns the hashes the primary edge explicitly declined to store. */
export async function zeUploadAssets(
  zephyr_engine: ZephyrEngine,
  {
    missingAssets,
    assetsMap,
    skippedHashes: bucketSkips,
    bucketUploads = [],
    startedAt = Date.now(),
  }: UploadAssetsOptions
): Promise<Set<string>> {
  const skippedHashes = new Set(bucketSkips);
  const logger = await zephyr_engine.logger;
  const appConfig = await zephyr_engine.application_configuration;

  // Secondary targets have independent hash lists, storage policies and warnings.
  await forEachLimit(
    additionalUploadTargets(appConfig).map(([environment, target]) => async () => {
      const config = { ...appConfig, EDGE_URL: target.edgeUrl, PLATFORM: target.type };
      if (config.PLATFORM === 'aws') await createBucket(config);
      const { hashes } = await getApplicationHashList({
        application_uid: zephyr_engine.application_uid,
        edge_url: target.edgeUrl,
        jwt: appConfig.jwt,
      });
      const missing = get_missing_assets({
        assetsMap,
        hash_set: { hash_set: new Set(hashes) },
      });
      await uploadToTarget(missing, config, environment);
    }),
    MAX_ENVIRONMENT_CONCURRENCY
  );

  if (appConfig.PLATFORM === 'aws') await createBucket(appConfig);
  if (!missingAssets.length && !skippedHashes.size && !bucketUploads.length) {
    logger({
      level: 'info',
      action: 'snapshot:assets:upload:empty',
      data: assetsUploadEmptyData(assetsMap),
      message: `No assets to upload, ${white('skipping')}...`,
    });
    return skippedHashes;
  }

  const uploaded = [
    ...bucketUploads,
    ...(await uploadToTarget(missingAssets, appConfig)),
  ];
  const durationMs = Date.now() - startedAt;
  const bytes = uploaded.reduce((sum, asset) => sum + asset.bytes, 0);
  const count = Object.keys(assetsMap).length;
  logger({
    level: 'info',
    action: 'snapshot:assets:upload:done',
    data: assetsUploadDoneData({
      uploaded,
      skippedCount: skippedHashes.size,
      count,
      bytes,
      durationMs,
    }),
    message: white(
      `(${whiteBright(
        uploaded.length.toString()
      )}/${white(count.toString())} assets uploaded in ${whiteBright(durationMs.toString())}ms, ${whiteBright((bytes / 1024).toFixed(2))}kb)`
    ),
  });
  return skippedHashes;

  async function uploadToTarget(
    assets: ZeBuildAsset[],
    config: ZeApplicationConfig,
    environment?: string
  ): Promise<UploadedAsset[]> {
    const send = config.PLATFORM === 'aws' ? uploadAwsFile : uploadFile;
    const results = await forEachLimit(
      assets.map(({ hash }) => async () => {
        const started = Date.now();
        const asset = assetsMap[hash];
        const result = await send({ hash, asset }, config);
        if (result === 'skipped_existing') return;
        if (result) {
          if (environment === undefined) skippedHashes.add(hash);
          warnOversizedFile(logger, asset, result, config.PLATFORM, environment);
          return;
        }

        const bytes = Buffer.byteLength(asset.buffer);
        const suffix = environment ? ` for env: ${whiteBright(environment)}` : '';
        ze_log.upload(
          `file ${asset.path} uploaded in ${Date.now() - started}ms (${(bytes / 1024).toFixed(2)}kb)${suffix}`
        );
        return { path: asset.path, bytes };
      }),
      MAX_MATCH_SIZE
    );
    return results.filter((asset) => asset !== undefined);
  }
}
