import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {
  forEachLimit,
  ZE_UPLOAD_OUTCOMES_HEADER,
  type Snapshot,
  type SnapshotAsset,
  type SnapshotAssetStore,
  type ZeBuildAsset,
  type ZeBuildAssetsMap,
} from 'zephyr-edge-contract';
import type { ZephyrEngine } from '../../../zephyr-engine';
import { ZeErrors, ZephyrError } from '../../errors';
import { getHttpErrorStatus, isNotImplementedError } from '../../http/http-failure';
import { canRouteToObjectStorage } from '../../http/akamai-storage';
import { makeRequest } from '../../http/http-request';
import {
  fileSizeRefusal,
  oversizedFile,
  type FileUploadResponse,
  type OversizedFile,
} from '../../http/upload-file';
import {
  warnOversizedFile,
  type UploadedAsset,
} from '../../edge-actions/upload-log-data';
import { ze_log } from '../../logging';
import type { ZeApplicationConfig } from '../../node-persist/upload-provider-options';

/**
 * Route eligible files above this encoded size to a configured bucket. EdgeKV accepts up
 * to 999,999 encoded bytes when the file stays on the direct path.
 */
export const STORE_THRESHOLD_BYTES = 500_000;
const UPLOAD_CONCURRENCY = 3;
const UNSUPPORTED_MEDIA_TYPE = 415;

/**
 * Already-compressed formats: gzip would not shrink them, so they are stored as they are
 * and served without `Content-Encoding`.
 */
const INCOMPRESSIBLE_EXTENSIONS: Record<string, true> = {
  // images
  '.png': true,
  '.jpg': true,
  '.jpeg': true,
  '.gif': true,
  '.webp': true,
  '.avif': true,
  '.ico': true,
  // fonts
  '.woff': true,
  '.woff2': true,
  // audio and video
  '.mp4': true,
  '.webm': true,
  '.mp3': true,
  '.ogg': true,
  '.wav': true,
  '.mov': true,
  '.m4a': true,
  '.m4v': true,
  // archives and other compressed containers
  '.zip': true,
  '.gz': true,
  '.br': true,
  '.zst': true,
  '.7z': true,
  '.rar': true,
  '.jar': true,
  '.apk': true,
  '.aab': true,
  '.ipa': true,
  '.pdf': true,
};

/** The edge has no Object Storage bucket, or predates stored assets (501). */
const NO_BUCKET = 'no-bucket';
/** The edge refuses to store this file type (415); it keeps the regular upload. */
const NOT_STORABLE = 'not-storable';

const gzipAsync = promisify(gzip);

interface Candidate {
  asset: SnapshotAsset;
  buffer: Buffer;
}

interface StoredObject {
  asset: SnapshotAsset;
  store: SnapshotAssetStore;
  bytes: Buffer;
}

interface UploadUrl {
  url: string;
  contentType: string;
  /** Signed headers the PUT must carry too (the body's `x-amz-content-sha256`). */
  headers?: Record<string, string>;
}

interface BucketProbe {
  /** The object stored while probing, if the edge took one. */
  first?: StoredObject;
  /** Index of the first candidate the probe did not try. */
  next: number;
}

export interface StoredAssetsResult {
  bucketUploads?: readonly UploadedAsset[];
  /** Files refused by the bucket must not be sent to EdgeKV or cached as present. */
  skippedHashes?: ReadonlySet<string>;
  /** Missing assets left for the regular upload. */
  regularAssets: ZeBuildAsset[];
  /** Hashes whose bytes live only in the bucket, not in the edge's own storage. */
  storedHashes: ReadonlySet<string>;
}

function isStorable(asset: SnapshotAsset, buffer: Buffer): boolean {
  if (!canRouteToObjectStorage(asset.path)) return false;
  // Each high byte in the worker's latin1 representation takes two UTF-8 bytes.
  if (buffer.length > STORE_THRESHOLD_BYTES) return true;
  if (buffer.length * 2 <= STORE_THRESHOLD_BYTES) return false;
  let encodedSize = buffer.length;
  for (const byte of buffer) {
    if (byte >= 0x80) encodedSize++;
    if (encodedSize > STORE_THRESHOLD_BYTES) return true;
  }
  return false;
}

function isCompressible(asset: SnapshotAsset): boolean {
  return INCOMPRESSIBLE_EXTENSIONS[extname(asset.path).toLowerCase()] !== true;
}

async function prepare({ asset, buffer }: Candidate): Promise<StoredObject> {
  const encoding = isCompressible(asset) ? 'gzip' : undefined;
  const bytes = encoding ? await gzipAsync(buffer, { level: 9 }) : buffer;
  const object = createHash('sha256').update(bytes).digest('hex');
  const store: SnapshotAssetStore = { object, size: bytes.length };
  if (encoding) store.encoding = encoding;
  return { asset, bytes, store };
}

/** `POST /upload?type=uploadUrl`: a presigned PUT, or why this object cannot be stored. */
async function requestUploadUrl(
  { asset, store }: StoredObject,
  { EDGE_URL, jwt }: ZeApplicationConfig
): Promise<UploadUrl | OversizedFile | typeof NO_BUCKET | typeof NOT_STORABLE> {
  const [ok, cause, data] = await makeRequest<FileUploadResponse & Partial<UploadUrl>>(
    {
      path: '/upload',
      base: EDGE_URL,
      query: { type: 'uploadUrl', hash: store.object, filename: asset.path },
    },
    {
      method: 'POST',
      headers: {
        [ZE_UPLOAD_OUTCOMES_HEADER]: '1',
        'x-file-path': asset.path,
        'x-file-size': String(asset.size),
        'x-stored-size': String(store.size),
        can_write_jwt: jwt,
      },
    }
  );
  if (ok) {
    const skipped = oversizedFile(data);
    if (skipped) return skipped;
    if (
      typeof data?.url === 'string' &&
      data.url &&
      typeof data.contentType === 'string' &&
      data.contentType
    ) {
      return { url: data.url, contentType: data.contentType, headers: data.headers };
    }
    throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
      type: 'uploadUrl',
      cause: new Error('Unexpected Object Storage signing response'),
    });
  }
  if (isNotImplementedError(cause)) return NO_BUCKET;
  if (getHttpErrorStatus(cause) === UNSUPPORTED_MEDIA_TYPE) return NOT_STORABLE;
  throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, { type: 'file', cause });
}

/**
 * PUTs the stored bytes. `Content-Type` and the edge's `headers` are signed and must be
 * sent as given; `Content-Encoding` is sent only for gzip bytes.
 */
async function putObject(
  { asset, bytes, store }: StoredObject,
  { url, contentType, headers: signed }: UploadUrl
): Promise<OversizedFile | undefined> {
  const start = Date.now();
  const headers: Record<string, string> = { ...signed, 'Content-Type': contentType };
  if (store.encoding) headers['Content-Encoding'] = store.encoding;
  // Third-party bucket URL: its 401/403 is a signature refusal, not Zephyr auth, so it
  // must not opt into invalidating the stored Zephyr credentials.
  const [ok, cause] = await makeRequest(url, { method: 'PUT', headers }, bytes);
  if (!ok) {
    const refusal = fileSizeRefusal(cause);
    if (refusal) return refusal;
    const status = ZephyrError.is(cause, ZeErrors.ERR_AUTH_ERROR)
      ? 401
      : ZephyrError.is(cause, ZeErrors.ERR_AUTH_FORBIDDEN_ERROR)
        ? 403
        : undefined;
    throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
      type: 'file',
      cause: status
        ? new Error(
            `The storage bucket refused the upload of ${asset.path} (HTTP ${status}): the upload URL signature is expired or does not match. Run the deploy again.`
          )
        : cause,
    });
  }
  ze_log.upload(
    `stored ${asset.path} (${bytes.length}B ${store.encoding ?? 'raw'}) in ${Date.now() - start}ms`
  );
  return undefined;
}

type StoreObject = (
  object: StoredObject,
  url: UploadUrl | OversizedFile
) => Promise<StoredObject | undefined>;

/** Stores one asset once the edge is known to have a bucket. */
async function storeCandidate(
  candidate: Candidate,
  appConfig: ZeApplicationConfig,
  store: StoreObject
): Promise<StoredObject | undefined> {
  const object = await prepare(candidate);
  const uploadUrl = await requestUploadUrl(object, appConfig);
  if (uploadUrl === NOT_STORABLE) return undefined;
  if (uploadUrl === NO_BUCKET) {
    throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
      type: 'file',
      cause: new Error('The worker stopped accepting stored assets during the upload'),
    });
  }
  return store(object, uploadUrl);
}

/**
 * Asks for upload URLs one asset at a time until the edge takes one (stores it) or
 * answers it has no bucket (resolves `undefined`). A 415 only rules out that asset.
 */
async function probeBucket(
  candidates: Candidate[],
  appConfig: ZeApplicationConfig,
  store: StoreObject
): Promise<BucketProbe | undefined> {
  for (const [index, candidate] of candidates.entries()) {
    const object = await prepare(candidate);
    const uploadUrl = await requestUploadUrl(object, appConfig);
    if (uploadUrl === NO_BUCKET) return undefined;
    if (uploadUrl === NOT_STORABLE) continue;
    return { first: await store(object, uploadUrl), next: index + 1 };
  }
  return { next: candidates.length };
}

/** Hashes of stored assets that no other, unstored snapshot entry still needs. */
function bucketOnlyHashes(snapshot: Snapshot, stored: StoredObject[]): Set<string> {
  const unstored = new Set(
    Object.values(snapshot.assets)
      .filter((asset) => !asset.store)
      .map((asset) => asset.hash)
  );
  return new Set(
    stored.map(({ asset }) => asset.hash).filter((hash) => !unstored.has(hash))
  );
}

/**
 * Akamai: stores assets above {@link STORE_THRESHOLD_BYTES} in the worker's Object
 * Storage bucket (gzipped unless already compressed), records `store` on their snapshot
 * entries and returns the assets left for the regular upload. Only successful PUTs get a
 * bucket pointer. A size refusal is reported at the time of the PUT. Other platforms, and
 * Akamai workers without a bucket (501), get `missingAssets` back unchanged.
 */
export async function uploadStoredAssets(
  zephyr_engine: ZephyrEngine,
  snapshot: Snapshot,
  assetsMap: ZeBuildAssetsMap,
  missingAssets: ZeBuildAsset[]
): Promise<StoredAssetsResult> {
  const unchanged = { regularAssets: missingAssets, storedHashes: new Set<string>() };
  const appConfig = await zephyr_engine.application_configuration;
  if (appConfig.PLATFORM !== 'akamai') return unchanged;

  const candidates = Object.values(snapshot.assets).flatMap((asset) => {
    const buffer = assetsMap[asset.hash]?.buffer;
    if (!buffer) return [];
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (!isStorable(asset, bytes)) return [];
    return [{ asset, buffer: bytes }];
  });
  // Probe with assets that need no gzip first: an edge without a bucket then costs none.
  candidates.sort(
    (left, right) =>
      Number(isCompressible(left.asset)) - Number(isCompressible(right.asset))
  );

  const skippedHashes = new Set<string>();
  const skippedFiles = (zephyr_engine.skipped_files ??= []);
  const store: StoreObject = async (object, url) => {
    const skipped = 'outcome' in url ? url : await putObject(object, url);
    if (!skipped) return object;
    // Report immediately, even if a different PUT later fails the batch.
    const report = warnOversizedFile(
      await zephyr_engine.logger,
      object.asset,
      {
        ...skipped,
        stored_size_bytes: skipped.stored_size_bytes ?? object.store.size,
        storage: 'object_storage',
      },
      appConfig.PLATFORM
    );
    skippedFiles.push(report);
    skippedHashes.add(object.asset.hash);
    return undefined;
  };
  const probe = await probeBucket(candidates, appConfig, store);
  if (!probe) {
    ze_log.upload(
      'Akamai worker has no Object Storage bucket (501); uploading large assets to EdgeKV'
    );
    return unchanged;
  }
  const rest = await forEachLimit(
    candidates
      .slice(probe.next)
      .map((candidate) => () => storeCandidate(candidate, appConfig, store)),
    UPLOAD_CONCURRENCY
  );
  const stored = [probe.first, ...rest].filter((object) => object !== undefined);
  for (const object of stored) object.asset.store = object.store;
  const storedHashes = bucketOnlyHashes(snapshot, stored);
  return {
    bucketUploads: stored.map(({ asset, store }) => ({
      path: asset.path,
      bytes: store.size,
    })),
    regularAssets: missingAssets.filter(
      (asset) => !storedHashes.has(asset.hash) && !skippedHashes.has(asset.hash)
    ),
    storedHashes,
    skippedHashes,
  };
}
