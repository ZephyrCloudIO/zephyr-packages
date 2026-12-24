import { ZE_UPLOAD_OUTCOMES_HEADER, type UploadableAsset } from 'zephyr-edge-contract';
import { ZeErrors, ZephyrError } from '../errors';
import type { ZeApplicationConfig } from '../node-persist/upload-provider-options';
import { getHttpErrorStatus } from './http-failure';
import {
  fileSizeRefusal,
  fileUploadResult,
  type FileUploadResult,
} from './upload-response';
import { makeRequest } from './http-request';

const MAX_UPLOAD_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 100;
const MAX_BODY_LENGTH = 500;

export interface UploadFileProps {
  hash: string;
  asset: UploadableAsset;
}

/** What the edge answered: the HTTP status and body, or the socket failure. */
function describeFailure(cause: Error): string {
  if (!ZephyrError.is(cause)) return cause.message;
  const template = (cause.template ?? {}) as Record<string, unknown>;
  const status = getHttpErrorStatus(cause);
  const body = String(cause.data?.['response'] ?? template['content'] ?? '').trim();
  if (status === undefined) return String(template['detail'] ?? cause.message);
  return `HTTP ${status}${body ? `: ${body.slice(0, MAX_BODY_LENGTH)}` : ''}`;
}

function uploadFailedError(
  { hash, asset }: UploadFileProps,
  cause: Error,
  attempts: number
): ZephyrError<'ERR_FAILED_UPLOAD'> {
  const failure = describeFailure(cause);
  const status = getHttpErrorStatus(cause);
  const retried = attempts > 1 ? `, after retries (${attempts} attempts)` : '';
  return new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
    type: `file "${asset.path}" (hash ${hash}, ${asset.size} bytes, ${failure}${retried})`,
    cause,
    data: {
      path: asset.path,
      hash,
      bytes: asset.size,
      ...(status === undefined ? {} : { status }),
      failure,
      attempts,
    },
  });
}

export async function uploadFile(
  props: UploadFileProps,
  { EDGE_URL, jwt }: ZeApplicationConfig
): Promise<FileUploadResult> {
  const { hash, asset } = props;
  const type = 'file';

  const options: RequestInit = {
    method: 'POST',
    headers: {
      [ZE_UPLOAD_OUTCOMES_HEADER]: '1',
      'x-file-size': asset.size.toString(),
      'x-file-path': asset.path,
      can_write_jwt: jwt,
      'Content-Type': 'application/octet-stream',
    },
  };

  // The file is addressed by its hash, so replaying the upload is safe.
  for (let attempt = 1; ; attempt++) {
    const [ok, cause, result] = await makeRequest<unknown>(
      {
        path: '/upload',
        base: EDGE_URL,
        query: { type, hash, filename: asset.path },
      },
      options,
      asset.buffer
    );

    if (ok) return fileUploadResult(result);

    const skipped = fileSizeRefusal(cause);
    if (skipped) return skipped;
    // 408, 425, 429, 5xx and retryable socket errors all arrive as unreachable errors.
    if (
      !ZephyrError.is(cause, ZeErrors.ERR_ZEPHYR_UNREACHABLE) ||
      attempt >= MAX_UPLOAD_ATTEMPTS
    ) {
      throw uploadFailedError(props, cause, attempt);
    }
    await new Promise((resolve) =>
      setTimeout(resolve, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1))
    );
  }
}
