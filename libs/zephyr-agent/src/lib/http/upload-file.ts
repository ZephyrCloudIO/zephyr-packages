import { type UploadableAsset } from 'zephyr-edge-contract';
import { ZeErrors, ZephyrError } from '../errors';
import {
  UploadProviderType,
  type ZeApplicationConfig,
} from '../node-persist/upload-provider-options';
import { getHttpErrorStatus } from './http-failure';
import { makeRequest } from './http-request';

const PAYLOAD_TOO_LARGE = 413;
const MAX_UPLOAD_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 100;
const MAX_BODY_LENGTH = 500;

export interface UploadFileProps {
  hash: string;
  asset: UploadableAsset;
}

/**
 * The edge's own storage cannot hold the file. The worker's explanation stays on the
 * cause and is shown as the reason.
 */
function fileTooLargeError(
  asset: UploadableAsset,
  platform: UploadProviderType,
  cause: Error
): ZephyrError<'ERR_FAILED_UPLOAD'> {
  const hint =
    platform === UploadProviderType.AKAMAI
      ? "Akamai EdgeKV cannot hold files that large. Files other than HTML, SVG and XML go to the integration's Object Storage bucket when its worker has one; otherwise make the file smaller."
      : 'The edge storage cannot hold files that large. Make the file smaller.';
  return new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
    type: `file "${asset.path}" (${asset.size} bytes)`,
    cause,
    data: { hint },
  });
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
  { EDGE_URL, jwt, PLATFORM }: ZeApplicationConfig
) {
  const { hash, asset } = props;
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

  // The file is addressed by its hash, so replaying the upload is safe.
  for (let attempt = 1; ; attempt++) {
    const [ok, cause] = await makeRequest(
      {
        path: '/upload',
        base: EDGE_URL,
        query: { type, hash, filename: asset.path },
      },
      options,
      asset.buffer
    );

    if (ok) return;

    if (getHttpErrorStatus(cause) === PAYLOAD_TOO_LARGE) {
      throw fileTooLargeError(asset, PLATFORM, cause);
    }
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
