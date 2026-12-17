import {
  forEachLimit,
  type ZeBuildAsset,
  type ZeUploadAssetsOptions,
} from 'zephyr-edge-contract';
import type { UploadOptions, ZephyrEngine } from '../../zephyr-engine';
import { zeUploadSnapshot } from '../edge-actions';
import {
  assetsUploadDoneData,
  assetsUploadEmptyData,
  warnOversizedFile,
} from '../edge-actions/upload-log-data';
import { update_hash_list } from '../edge-hash-list/distributed-hash-control';
import { getApplicationConfiguration } from '../edge-requests/get-application-configuration';
import { ZeErrors, ZephyrError } from '../errors';
import { makeRequest } from '../http/http-request';
import {
  fileSizeRefusal,
  type OversizedFile,
  type UploadFileProps,
} from '../http/upload-file';
import { ze_log } from '../logging';
import { white, whiteBright } from '../logging/picocolor';
import type { ZeApplicationConfig } from '../node-persist/upload-provider-options';
import {
  uploadAssets as fallbackUploadAssets,
  type UploadAssetsOptions,
  uploadBuildStatsAndEnableEnvs,
} from './upload-base';

const AWS_MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;
const AWS_UPLOAD_CONCURRENCY = 6;

export async function awsUploadStrategy(
  zephyr_engine: ZephyrEngine,
  { snapshot, getDashData, assets: { assetsMap, missingAssets } }: UploadOptions
): Promise<string> {
  const snapshotSize = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
  if (snapshotSize > AWS_MAX_SNAPSHOT_BYTES) {
    const opts = {
      entity_name: 'snapshot',
      entity_size: snapshotSize,
      max_allowed_size: AWS_MAX_SNAPSHOT_BYTES,
    };
    throw new ZephyrError(ZeErrors.ERR_MAX_PAYLOAD_SIZE_EXCEEDED, opts);
  }

  await createBucket(zephyr_engine.application_uid);
  await uploadAssets(zephyr_engine, { assetsMap, missingAssets }).catch((error) => {
    // Backwards compatibility after new AWS integration workflow to
    // enable bigger body size upload.
    // It can be removed after new AWS integration gets stabilized
    if (error.cause?.template?.content === 'Not Implemented') {
      return fallbackUploadAssets(zephyr_engine, { assetsMap, missingAssets });
    }
    throw error;
  });
  const versionUrl = await zeUploadSnapshot(zephyr_engine, { snapshot });

  // Waits for the API's upload decision: when permission profiles are enforced and the
  // API answers in time, the reply carries `outcome`, and a denied deploy throws ZE10038
  await uploadBuildStatsAndEnableEnvs(zephyr_engine, { getDashData, versionUrl });

  return versionUrl;
}

export async function createBucket(application_uid: string): Promise<void> {
  const { EDGE_URL, jwt } = await getApplicationConfiguration({
    application_uid,
  });

  const options: RequestInit = {
    method: 'POST',
    headers: {
      can_write_jwt: jwt,
    },
  };

  const url = new URL('/upload', EDGE_URL);
  url.searchParams.append('type', 'bucket');

  const [ok, cause] = await makeRequest(url, options);

  if (!ok) {
    throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
      type: 'bucket',
      cause,
    });
  }

  ze_log.snapshot('Done: bucket initialized...');
}

async function uploadAssets(
  zephyr_engine: ZephyrEngine,
  { assetsMap, missingAssets }: UploadAssetsOptions
) {
  const skippedHashes = await zeUploadAssets(zephyr_engine, {
    missingAssets,
    assetsMap,
  });
  if (missingAssets.length) {
    const application_uid = zephyr_engine.application_uid;
    await update_hash_list(
      application_uid,
      Object.keys(assetsMap).filter((hash) => !skippedHashes.has(hash))
    );
  }
}

async function zeUploadAssets(
  zephyr_engine: ZephyrEngine,
  { missingAssets, assetsMap }: ZeUploadAssetsOptions
): Promise<Set<string>> {
  const skippedHashes = new Set<string>();
  const count = Object.keys(assetsMap).length;
  const logger = await zephyr_engine.logger;
  const appConfig = await zephyr_engine.application_configuration;

  if (missingAssets.length === 0) {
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
    AWS_UPLOAD_CONCURRENCY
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

  function skip(asset: ZeBuildAsset, result: OversizedFile) {
    skippedHashes.add(asset.hash);
    warnOversizedFile(logger, asset, result, 'aws');
  }

  async function upload_missing_asset(asset: ZeBuildAsset): Promise<void> {
    const start = Date.now();
    const assetWithBuffer = assetsMap[asset.hash];
    const assetSize = assetWithBuffer?.buffer?.length / 1024;

    const result = await getUploadUrl(
      {
        hash: asset.hash,
        asset: assetWithBuffer,
      },
      appConfig
    );

    if ('outcome' in result) {
      if (result.outcome !== 'skipped_too_large') {
        throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
          type: 'uploadUrl',
          cause: new Error('Unexpected upload URL response'),
        });
      }
      return skip(asset, result);
    }
    if ('message' in result) {
      // File exists
      return;
    }

    const [ok, cause] = await makeRequest(
      result.url,
      {
        method: 'PUT',
        headers: {
          'Content-Type': result.contentType,
        },
      },
      asset.buffer
    );

    if (!ok) {
      const refusal = fileSizeRefusal(cause);
      if (refusal) return skip(asset, refusal);
      throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
        type: 'file',
        cause,
      });
    }

    const fileUploaded = Date.now() - start;

    totalSize += assetSize;
    totalBytes += assetWithBuffer?.buffer?.length ?? 0;

    ze_log.upload(
      `file ${asset.path} uploaded in ${fileUploaded}ms (${assetSize.toFixed(2)}kb)`
    );
  }

  async function getUploadUrl(
    { hash, asset }: UploadFileProps,
    { EDGE_URL, jwt }: ZeApplicationConfig
  ) {
    const type = 'uploadUrl';
    const options: RequestInit = {
      method: 'POST',
      headers: {
        'x-file-size': asset.size.toString(),
        'x-file-path': asset.path,
        can_write_jwt: jwt,
        'Content-Type': 'application/octet-stream',
      },
    };

    const [ok, cause, data] = await makeRequest<
      { url: string; contentType: string } | { message: string } | OversizedFile
    >(
      {
        path: '/upload',
        base: EDGE_URL,
        query: { type, hash, filename: asset.path },
      },
      options
    );

    if (!ok) {
      throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
        type,
        cause,
      });
    }

    return data;
  }
}
