import { ZE_UPLOAD_OUTCOMES_HEADER } from 'zephyr-edge-contract';
import { ZeErrors, ZephyrError } from '../errors';
import type { ZeApplicationConfig } from '../node-persist/upload-provider-options';
import { isNotImplementedError } from './http-failure';
import { makeRequest } from './http-request';
import {
  fileSizeRefusal,
  isExistingFile,
  uploadFile,
  oversizedFile,
  type FileUploadResponse,
  type FileUploadResult,
  type OversizedFile,
  type UploadFileProps,
} from './upload-file';

// Keep the existing file policy during rollout to workers that still sign oversized PUTs.
const AWS_MAX_FILE_BYTES = 20 * 1024 * 1024;

export async function createBucket({ EDGE_URL, jwt }: ZeApplicationConfig) {
  const url = new URL('/upload', EDGE_URL);
  url.searchParams.set('type', 'bucket');
  const [ok, cause] = await makeRequest(url, {
    method: 'POST',
    headers: { can_write_jwt: jwt },
  });
  if (!ok) throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, { type: 'bucket', cause });
}

export async function uploadAwsFile(
  file: UploadFileProps,
  config: ZeApplicationConfig
): Promise<FileUploadResult> {
  const { hash, asset } = file;
  const [ok, cause, result] = await makeRequest<
    FileUploadResponse & { url?: string; contentType?: string }
  >(
    {
      path: '/upload',
      base: config.EDGE_URL,
      query: { type: 'uploadUrl', hash, filename: asset.path },
    },
    {
      method: 'POST',
      headers: {
        [ZE_UPLOAD_OUTCOMES_HEADER]: '1',
        'x-file-size': String(asset.size),
        'x-file-path': asset.path,
        can_write_jwt: config.jwt,
        'Content-Type': 'application/octet-stream',
      },
    }
  );

  const legacyRefusal: OversizedFile | undefined =
    asset.size > AWS_MAX_FILE_BYTES
      ? {
          outcome: 'skipped_too_large',
          size_bytes: asset.size,
          limit_bytes: AWS_MAX_FILE_BYTES,
        }
      : undefined;
  if (!ok) {
    // Older AWS workers only implement direct uploads. Retry just this file.
    if (isNotImplementedError(cause)) return legacyRefusal ?? uploadFile(file, config);
    throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, { type: 'uploadUrl', cause });
  }
  const skipped = oversizedFile(result);
  if (skipped) return skipped;
  if (result && isExistingFile(result)) return 'skipped_existing';
  if (
    !result ||
    typeof result.url !== 'string' ||
    !result.url ||
    typeof result.contentType !== 'string' ||
    !result.contentType
  ) {
    throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
      type: 'uploadUrl',
      cause: new Error('Unexpected upload URL response'),
    });
  }

  if (legacyRefusal) return legacyRefusal;

  const [stored, error] = await makeRequest(
    result.url,
    { method: 'PUT', headers: { 'Content-Type': result.contentType } },
    asset.buffer
  );
  if (!stored) {
    const refusal = fileSizeRefusal(error);
    if (refusal) return refusal;
    throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, { type: 'file', cause: error });
  }
  return undefined;
}
