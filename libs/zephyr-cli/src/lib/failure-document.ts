import { stripVTControlCharacters } from 'node:util';
import {
  getZephyrErrorCategory,
  redactString,
  ZeErrors,
  ZephyrError,
  type ZephyrErrorCategory,
} from 'zephyr-agent';

export const FAILURE_DOCUMENT_SCHEMA_VERSION = '1.2.0';

/**
 * What `ze-cli deploy --format json` prints on stdout when it fails. The only document on
 * stdout, so a script can parse it whatever the outcome. Success prints the deploy result
 * instead, and the exit code tells the two apart.
 */
export interface FailureDocument {
  schemaVersion: typeof FAILURE_DOCUMENT_SCHEMA_VERSION;
  ok: false;
  error: {
    /**
     * Zephyr error code, for example `ZE50001`. `ZE00000` when the error is not a Zephyr
     * error.
     */
    code: string;
    /**
     * Code of the root cause when a wrapper error hides it, for example `ZE50001` behind
     * `ZE20014`. Absent otherwise.
     */
    reason?: string;
    kind: ZephyrErrorCategory;
    /** Redacted message without colors. */
    message: string;
    /**
     * URL of the version Zephyr kept although the deploy failed: a deploy a permission
     * profile denied (`ZE10038`). Absent otherwise. Added in schema 1.1.0.
     */
    versionUrl?: string;
    /** Status and validated attempt for a publication conflict or lost confirmation. */
    httpStatus?: number;
    publicationAttemptId?: string;
  };
}

/** The kept version's URL from the error data, also on a wrapper's cause. */
function keptVersionUrl(error: unknown): string | undefined {
  for (let current = error; ZephyrError.is(current); current = current.cause) {
    const versionUrl = current.data?.['versionUrl'];
    if (typeof versionUrl === 'string' && versionUrl) return versionUrl;
  }
  return undefined;
}

function publicationDetails(error: unknown) {
  const code = ZephyrError.toZeCode(ZeErrors.ERR_PUBLICATION_UNCONFIRMED);
  const details: Partial<
    Pick<FailureDocument['error'], 'httpStatus' | 'publicationAttemptId' | 'message'>
  > = {};
  for (let current = error; ZephyrError.is(current); current = current.cause) {
    if (current.reason !== code && current.code !== code) continue;
    if (current.code === code)
      details.message = stripVTControlCharacters(redactString(current.message));
    const httpStatus = current.data?.['httpStatus'];
    const id = current.data?.['publicationAttemptId'];
    if (
      typeof httpStatus === 'number' &&
      Number.isInteger(httpStatus) &&
      httpStatus >= 100 &&
      httpStatus <= 599
    )
      details.httpStatus = httpStatus;
    if (
      typeof id === 'string' &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
    )
      details.publicationAttemptId = id;
  }
  return details;
}

export function createFailureDocument(error: unknown): FailureDocument {
  const zephyrError = ZephyrError.is(error) ? error : undefined;
  const message =
    zephyrError?.message ??
    (error instanceof Error ? error.message : String(error ?? 'Unknown error'));
  const details = publicationDetails(error);
  const versionUrl = details.message ? undefined : keptVersionUrl(error);
  return {
    schemaVersion: FAILURE_DOCUMENT_SCHEMA_VERSION,
    ok: false,
    error: {
      code: zephyrError?.code ?? 'ZE00000',
      ...(zephyrError?.reason && zephyrError.reason !== zephyrError.code
        ? { reason: zephyrError.reason }
        : {}),
      kind: getZephyrErrorCategory(error),
      message: stripVTControlCharacters(redactString(message)),
      ...details,
      ...(versionUrl ? { versionUrl } : {}),
    },
  };
}
