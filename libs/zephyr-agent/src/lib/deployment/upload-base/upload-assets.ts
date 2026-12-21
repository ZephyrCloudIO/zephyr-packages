import { update_hash_list } from '../../edge-hash-list/distributed-hash-control';
import {
  zeUploadAssets,
  type UploadAssetsOptions,
} from '../../edge-actions/ze-upload-assets';
import type { ZephyrEngine } from '../../../zephyr-engine';

export async function uploadAssets(
  zephyr_engine: ZephyrEngine,
  options: UploadAssetsOptions & { storedHashes?: ReadonlySet<string> }
) {
  const { missingAssets, assetsMap, storedHashes } = options;
  const skippedHashes = await zeUploadAssets(zephyr_engine, options);
  if (missingAssets.length) {
    const application_uid = zephyr_engine.application_uid;
    // A bucket-only hash recorded here would be skipped by a later build against an
    // edge without a bucket, and that asset would 404.
    const hashes = Object.keys(assetsMap).filter(
      (hash) => !storedHashes?.has(hash) && !skippedHashes.has(hash)
    );
    if (hashes.length) await update_hash_list(application_uid, hashes);
  }
}
