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

export type FileUploadResult = OversizedFile | 'skipped_existing' | undefined;

export interface FileUploadResponse {
  outcome?: string;
  message?: string;
  size_bytes?: unknown;
  stored_size_bytes?: unknown;
  limit_bytes?: unknown;
}

// Only forward known byte counts from the edge to logs and the CLI.
export function oversizedFile(result: FileUploadResponse): OversizedFile | undefined {
  if (result?.outcome !== 'skipped_too_large') return;
  const skip: OversizedFile = { outcome: 'skipped_too_large' };
  for (const key of ['size_bytes', 'stored_size_bytes', 'limit_bytes'] as const) {
    const value = result[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
      skip[key] = value;
  }
  return skip;
}

export function isExistingFile(result: FileUploadResponse): boolean {
  return (
    result.outcome === 'skipped_existing' ||
    result.message === 'Skipping upload for existing files.' ||
    result.message === 'Already stored'
  );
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
): Promise<FileUploadResult> {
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

  const [ok, cause, result] = await makeRequest<FileUploadResponse>(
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
  const refusal = oversizedFile(result);
  if (refusal) return refusal;
  return result && isExistingFile(result) ? 'skipped_existing' : undefined;
}
