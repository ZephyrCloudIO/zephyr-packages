import type { ZeBuildAsset, ZeBuildAssetsMap } from 'zephyr-edge-contract';
import type { JsonValue, LogEvent } from '../logging/ze-log-event';
import { canRouteToObjectStorage } from '../http/akamai-storage';
import { UploadProviderType } from '../node-persist/upload-provider-options';
import type { OversizedFile } from '../http/upload-response';

const LARGEST_ASSETS_LIMIT = 5;

function formatSize(bytes: number, decimal: boolean): string {
  if (decimal && bytes >= 1000) {
    const [unit, scale]: [string, number] =
      bytes >= 1e9 ? ['GB', 1e9] : bytes >= 1e6 ? ['MB', 1e6] : ['KB', 1e3];
    return `${Number((bytes / scale).toFixed(2))} ${unit} (${bytes} bytes)`;
  }
  return bytes < 1024 * 1024
    ? `${bytes} bytes`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MiB (${bytes} bytes)`;
}

export interface SkippedFile {
  path: string;
  provider: string;
  target: 'primary' | 'environment';
  environment?: string;
  sizeBytes: number;
  limitBytes?: number;
  storedSizeBytes?: number;
  httpStatus?: 413;
  outcome: 'skipped_too_large';
}

/** Names an upload destination in a message and in the event's `data`. */
export function describeTarget(environment?: string): {
  destination: string;
  fields: { target: 'primary' } | { target: 'environment'; environment: string };
} {
  return environment === undefined
    ? { destination: 'the primary edge', fields: { target: 'primary' } }
    : {
        destination: `environment "${environment}"`,
        fields: { target: 'environment', environment },
      };
}

/** One local warning and one correlated remote event per declined file and target. */
export function warnOversizedFile(
  logger: LogEvent,
  asset: Pick<ZeBuildAsset, 'path' | 'hash' | 'size'>,
  skip: OversizedFile & { storage?: 'object_storage' },
  provider: string,
  environment?: string
): SkippedFile {
  const { limit_bytes, stored_size_bytes, http_status } = skip;
  const size_bytes = skip.size_bytes ?? asset.size;
  const { destination, fields } = describeTarget(environment);
  const akamai = provider === UploadProviderType.AKAMAI;
  const backend = skip.storage ?? (akamai ? 'edgekv' : undefined);
  const label = akamai
    ? backend === 'object_storage'
      ? 'Akamai Object Storage'
      : 'Akamai EdgeKV'
    : provider;
  const size = (bytes: number) => formatSize(bytes, akamai);
  const stored =
    stored_size_bytes === undefined || stored_size_bytes === size_bytes
      ? ''
      : `, ${size(stored_size_bytes)} encoded`;
  const limit = limit_bytes === undefined ? '' : ` of ${size(limit_bytes)}`;
  const hint = asset.path.endsWith('.map')
    ? 'Keep this source map separately for debugging.'
    : 'Deployment will continue, but this runtime file may be unavailable. The app may fail to load. Reduce or split the file and redeploy.';
  const bucketHint =
    environment === undefined &&
    backend === 'edgekv' &&
    canRouteToObjectStorage(asset.path)
      ? ' For eligible files, configure Object Storage on the Akamai integration.'
      : '';
  logger({
    level: 'warn',
    action: 'snapshot:assets:upload:skipped',
    message: `Skipped "${asset.path}" on ${destination} (${label}). File size ${size(size_bytes)}${stored}. The upload exceeds the target limit${limit}. ${hint}${bucketHint}`,
    data: {
      outcome: skip.outcome,
      file_name: asset.path,
      hash: asset.hash,
      size_bytes,
      provider,
      ...(backend && { storage: backend }),
      ...fields,
      ...(limit_bytes === undefined ? {} : { limit_bytes }),
      ...(stored_size_bytes === undefined ? {} : { stored_size_bytes }),
      ...(http_status === undefined ? {} : { http_status }),
    },
  });
  return {
    path: asset.path,
    provider,
    target: fields.target,
    environment,
    outcome: skip.outcome,
    sizeBytes: size_bytes,
    limitBytes: limit_bytes,
    storedSizeBytes: stored_size_bytes,
    httpStatus: http_status,
  };
}

export type UploadedAsset = { path: string; bytes: number };

/** Only count writes that completed on the primary target, including bucket PUTs. */
export function assetsUploadDoneData(props: {
  uploaded: readonly UploadedAsset[];
  count: number;
  bytes: number;
  durationMs: number;
  skippedCount: number;
}): Record<string, JsonValue> {
  const { uploaded, count, bytes, durationMs, skippedCount } = props;
  return {
    assets_uploaded: uploaded.length,
    ...(skippedCount ? { assets_skipped_too_large: skippedCount } : {}),
    assets_total: count,
    bytes,
    duration_ms: durationMs,
    outcome: uploaded.length ? 'uploaded' : 'skipped',
    largest_assets: [...uploaded]
      .sort((left, right) => right.bytes - left.bytes)
      .slice(0, LARGEST_ASSETS_LIMIT),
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
