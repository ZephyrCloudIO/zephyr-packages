import { type UploadableAsset } from 'zephyr-edge-contract';
import { ZeErrors, ZephyrError } from '../errors';
import type { ZeApplicationConfig } from '../node-persist/upload-provider-options';
import { getHttpErrorStatus } from './http-failure';
import { makeRequest } from './http-request';

const PAYLOAD_TOO_LARGE = 413;

export interface UploadFileProps {
  hash: string;
  asset: UploadableAsset;
}

export interface OversizedFile {
  outcome: 'skipped_too_large';
  size_bytes?: number;
  limit_bytes?: number;
  stored_size_bytes?: number;
  http_status?: 413;
}

/** Only for requests carrying file bytes. A proxy or an older edge may omit the limit. */
export function fileSizeRefusal(cause: unknown): OversizedFile | undefined {
  return getHttpErrorStatus(cause) === PAYLOAD_TOO_LARGE
    ? { outcome: 'skipped_too_large', http_status: PAYLOAD_TOO_LARGE }
    : undefined;
}

export async function uploadFile(
  { hash, asset }: UploadFileProps,
  { EDGE_URL, jwt }: ZeApplicationConfig
) {
  const type = 'file';

  const options: RequestInit = {
    method: 'POST',
    headers: {
      'x-file-size': asset.size.toString(),
      'x-file-path': asset.path,
      can_write_jwt: jwt,
      'Content-Type': 'application/octet-stream',
    },
  };

  const [ok, cause, result] = await makeRequest<OversizedFile | { outcome?: undefined }>(
    {
      path: '/upload',
      base: EDGE_URL,
      query: { type, hash, filename: asset.path },
    },
    options,
    asset.buffer
  );

  if (!ok) {
    const skipped = fileSizeRefusal(cause);
    if (skipped) return skipped;
    throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
      type: 'file',
      cause,
    });
  }

  // A normal 202 means the edge already has the hash. Only an explicit
  // storage-limit skip means the file is unavailable on this target.
  return result?.outcome === 'skipped_too_large' ? result : undefined;
}
