import type { ZeBuildAsset, ZeBuildAssetsMap } from 'zephyr-edge-contract';
import type { JsonValue, LogEvent } from '../logging/ze-log-event';
import type { OversizedFile } from '../http/upload-file';

const LARGEST_ASSETS_LIMIT = 5;

function formatSize(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${bytes} bytes`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MiB (${bytes} bytes)`;
}

/** One local warning and one correlated remote event per declined file and target. */
export function warnOversizedFile(
  logger: LogEvent,
  asset: Pick<ZeBuildAsset, 'path' | 'hash' | 'size'>,
  skip: OversizedFile,
  provider: string,
  environment?: string
) {
  const { limit_bytes, stored_size_bytes, http_status } = skip;
  const size_bytes = skip.size_bytes ?? asset.size;
  const target = environment ? `environment "${environment}"` : 'the primary edge';
  const stored =
    stored_size_bytes === undefined ? '' : `, ${formatSize(stored_size_bytes)} encoded`;
  const limit = limit_bytes === undefined ? '' : ` of ${formatSize(limit_bytes)}`;
  const hint = asset.path.endsWith('.map')
    ? 'Keep this source map separately for debugging.'
    : 'Reduce or split this file. The app may fail to load without it.';
  logger({
    level: 'warn',
    action: 'snapshot:assets:upload:skipped',
    message: `Skipped "${asset.path}" on ${target} (${provider}). File size ${formatSize(size_bytes)}${stored}. The upload exceeds the target limit${limit}. ${hint}`,
    data: {
      outcome: skip.outcome,
      file_name: asset.path,
      hash: asset.hash,
      size_bytes,
      provider,
      environment: environment ?? 'primary',
      ...(limit_bytes === undefined ? {} : { limit_bytes }),
      ...(stored_size_bytes === undefined ? {} : { stored_size_bytes }),
      ...(http_status === undefined ? {} : { http_status }),
    },
  });
}

/** Size of an asset as uploaded: its buffer when present, otherwise its declared size. */
export function assetBytes(asset: ZeBuildAsset, assetsMap: ZeBuildAssetsMap): number {
  return assetsMap[asset.hash]?.buffer?.length ?? asset.size ?? 0;
}

/** `data` for `snapshot:assets:upload:done`. */
export function assetsUploadDoneData(props: {
  missingAssets: readonly ZeBuildAsset[];
  assetsMap: ZeBuildAssetsMap;
  bytes: number;
  durationMs: number;
  skippedCount?: number;
}): Record<string, JsonValue> {
  const { missingAssets, assetsMap, bytes, durationMs } = props;

  const largest_assets = missingAssets
    .map((asset) => ({ path: asset.path, bytes: assetBytes(asset, assetsMap) }))
    .sort((left, right) => right.bytes - left.bytes)
    .slice(0, LARGEST_ASSETS_LIMIT);

  return {
    assets_uploaded: missingAssets.length,
    ...(props.skippedCount ? { assets_skipped_too_large: props.skippedCount } : {}),
    assets_total: Object.keys(assetsMap).length,
    bytes,
    duration_ms: durationMs,
    outcome: missingAssets.length ? 'uploaded' : 'skipped',
    largest_assets,
  };
}

/** `data` for `snapshot:assets:upload:empty`. */
export function assetsUploadEmptyData(
  assetsMap: ZeBuildAssetsMap
): Record<string, JsonValue> {
  return {
    assets_uploaded: 0,
    assets_total: Object.keys(assetsMap).length,
    bytes: 0,
    outcome: 'skipped',
  };
}
