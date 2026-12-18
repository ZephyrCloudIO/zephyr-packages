import type { UploadOptions, ZephyrEngine } from '../../zephyr-engine';
import { zeUploadSnapshot } from '../edge-actions';
import { ZeErrors, ZephyrError } from '../errors';
import { uploadAssets } from './upload-base/upload-assets';
import { uploadBuildStatsAndEnableEnvs } from './upload-base';

const AWS_MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;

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

  await uploadAssets(zephyr_engine, { assetsMap, missingAssets });
  const versionUrl = await zeUploadSnapshot(zephyr_engine, { snapshot });

  // Waits for the API's upload decision: when permission profiles are enforced and the
  // API answers in time, the reply carries `outcome`, and a denied deploy throws ZE10038
  await uploadBuildStatsAndEnableEnvs(zephyr_engine, { getDashData, versionUrl });

  return versionUrl;
}
