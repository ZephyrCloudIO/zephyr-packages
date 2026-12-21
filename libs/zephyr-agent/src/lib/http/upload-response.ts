import {
  safe_json_parse,
  ZE_UPLOAD_OUTCOMES_HEADER,
  type FileUploadSkip,
  type UploadUrlResponse,
} from 'zephyr-edge-contract';
import { ZeErrors, ZephyrError } from '../errors';
import { getHttpErrorContent, getHttpErrorStatus } from './http-failure';

export type OversizedFile = Omit<
  Extract<FileUploadSkip, { outcome: 'skipped_too_large' }>,
  'message'
> & {
  http_status?: 413;
};

export type FileUploadResult = OversizedFile | 'skipped_existing' | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Copy only valid byte counts, never arbitrary error details or signed URLs. */
function sizeRefusal(value: unknown): OversizedFile {
  const skip: OversizedFile = { outcome: 'skipped_too_large' };
  if (isRecord(value)) {
    for (const key of ['size_bytes', 'stored_size_bytes', 'limit_bytes'] as const) {
      const bytes = value[key];
      if (typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0) {
        skip[key] = bytes;
      }
    }
  }
  return skip;
}

/** Only for requests carrying file bytes. A proxy or an older edge may omit the limit. */
export function fileSizeRefusal(cause: unknown): OversizedFile | undefined {
  if (getHttpErrorStatus(cause) !== 413) return;
  const content = getHttpErrorContent(cause);
  const problem = content ? safe_json_parse<unknown>(content) : undefined;
  return { ...sizeRefusal(problem), http_status: 413 };
}

export function fileUploadResult(value: unknown): FileUploadResult {
  if (!isRecord(value)) return;
  const outcome = value['outcome'];
  if (outcome === 'skipped_too_large') return sizeRefusal(value);
  // Only legacy workers identify an existing file by message alone.
  if (
    outcome === 'skipped_existing' ||
    (outcome === undefined && value['message'] === 'Skipping upload for existing files.')
  ) {
    return 'skipped_existing';
  }
  return undefined;
}

function isUploadUrlResponse(value: unknown): value is UploadUrlResponse {
  if (!isRecord(value)) return false;
  const { url, contentType, headers } = value;
  if (
    typeof url !== 'string' ||
    !url.trim() ||
    typeof contentType !== 'string' ||
    !contentType.trim() ||
    /[\r\n]/.test(contentType)
  ) {
    return false;
  }
  try {
    const parsed = new URL(url);
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password
    ) {
      return false;
    }
  } catch {
    return false;
  }
  if (headers === undefined) return true;
  return (
    isRecord(headers) &&
    Object.entries(headers).every(
      ([name, header]) =>
        name.toLowerCase() !== ZE_UPLOAD_OUTCOMES_HEADER &&
        typeof header === 'string' &&
        !/[\r\n]/.test(header)
    )
  );
}

/** Strip unrelated response fields so a new signer outcome cannot masquerade as a skip. */
export function parseUploadUrlResponse(value: unknown): UploadUrlResponse {
  if (!isUploadUrlResponse(value)) {
    throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
      type: 'uploadUrl',
      cause: new Error('Unexpected upload URL response'),
    });
  }
  const { url, contentType, headers } = value;
  return { url, contentType, headers };
}
