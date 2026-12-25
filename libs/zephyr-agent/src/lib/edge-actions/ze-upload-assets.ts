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
  describeTarget,
  warnOversizedFile,
  type UploadedAsset,
} from './upload-log-data';
import { getApplicationHashList } from '../edge-requests/get-application-hash-list';
import { createBucket, uploadAwsFile } from '../http/upload-aws-file';
import { uploadFile } from '../http/upload-file';
import type { FileUploadResult } from '../http/upload-response';
import { additionalUploadTargets } from '../http/upload-targets';
import { ZephyrError } from '../errors';
import { ze_log } from '../logging';
import type { JsonValue } from '../logging/ze-log-event';
import { white, whiteBright } from '../logging/picocolor';
import {
  UploadProviderType,
  type ZeApplicationConfig,
} from '../node-persist/upload-provider-options';

async function prepareFileUpload(config: ZeApplicationConfig) {
  if (config.PLATFORM !== UploadProviderType.AWS) return uploadFile;
  await createBucket(config);
  return uploadAwsFile;
}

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
  // Keep late completions from a failed batch on the original build's list.
  const skippedFiles = (zephyr_engine.skipped_files ??= []);
  const logger = await zephyr_engine.logger;
  const appConfig = await zephyr_engine.application_configuration;

  // Secondary targets have independent hash lists, storage policies and warnings.
  await forEachLimit(
    additionalUploadTargets(appConfig).map(([environment, target]) => async () => {
      const config = { ...appConfig, EDGE_URL: target.edgeUrl, PLATFORM: target.type };
      const send = await prepareFileUpload(config);
      const { hashes } = await getApplicationHashList({
        application_uid: zephyr_engine.application_uid,
        edge_url: target.edgeUrl,
        jwt: appConfig.jwt,
      });
      const missing = get_missing_assets({
        assetsMap,
        hash_set: { hash_set: new Set(hashes) },
      });
      await uploadToTarget(missing, config, send, environment);
    }),
    MAX_ENVIRONMENT_CONCURRENCY
  );

  const send = await prepareFileUpload(appConfig);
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
    ...(await uploadToTarget(missingAssets, appConfig, send)),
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
    send: typeof uploadFile,
    environment?: string
  ): Promise<UploadedAsset[]> {
    const results = await forEachLimit(
      assets.map(({ hash }) => async () => {
        const started = Date.now();
        const asset = assetsMap[hash];
        let result: FileUploadResult;
        try {
          result = await send({ hash, asset }, config);
        } catch (error) {
          const { destination, fields } = describeTarget(environment);
          logger({
            level: 'info',
            action: 'snapshot:assets:upload:failed',
            data: {
              ...(ZephyrError.is(error) && (error.data as Record<string, JsonValue>)),
              ...fields,
            },
            message: `Upload to ${destination} failed: ${error instanceof Error ? error.message : String(error)}`,
          });
          throw error;
        }
        if (result === 'skipped_existing') return;
        if (result) {
          if (environment === undefined) skippedHashes.add(hash);
          const skipped = warnOversizedFile(
            logger,
            asset,
            result,
            config.PLATFORM,
            environment
          );
          skippedFiles.push(skipped);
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
