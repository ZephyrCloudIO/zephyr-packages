import {
  safe_json_parse,
  ZE_API_ENDPOINT_HOST,
  ZE_IS_PREVIEW,
  ze_api_gateway,
  ZEPHYR_API_ENDPOINT,
} from 'zephyr-edge-contract';
import { environmentDeniedError } from '../deployment/deploy-denied';
import { ZeErrors, ZephyrError } from '../errors';
import { ze_log } from '../logging/debug';
import { cleanTokens } from '../node-persist/token';
import { redactString, redactUrl, safeStringifyForLogging } from '../security/redaction';
import { fetchWithRetries } from './fetch-with-retries';
import { createHttpResponseError, NOT_IMPLEMENTED_MESSAGE } from './http-failure';

/** Http request wrapper that returns a tuple with the response data or an error. */
export type HttpResponse<T> =
  | [ok: true, error: null, data: T, status?: number]
  | [ok: false, error: Error];

export interface HttpRequestOptions extends RequestInit {
  /** Include the HTTP status when a caller distinguishes successful responses. */
  includeStatus?: boolean;
  /** Set to zero for mutations that must not be replayed after an ambiguous failure. */
  retries?: number;
  /** Optional budget across all attempts, in milliseconds. */
  deadlineMs?: number;
  /**
   * The credential this request authenticates with. A 401 invalidates only this
   * credential, so a delayed response cannot remove a newer token persisted by another
   * process. Authenticated callers should always set it alongside the `Authorization`
   * header; omitting it falls back to invalidating all stored authentication.
   */
  credentialToken?: string;
  /**
   * Whether a 401 from this endpoint proves the credential itself is dead.
   *
   * Only endpoints that authoritatively validate the credential may opt in, because
   * invalidation deletes persisted authentication for every later request in the process.
   * An endpoint can reject an otherwise-valid credential for its own reasons — it is not
   * authorized for that route, the route is misconfigured, the route is unavailable on
   * that deployment — and optional work such as log upload must never turn that into a
   * failed deployment.
   *
   * Leaving this off is safe: `checkAuth` invalidates expired credentials by expiry
   * before any request runs, and `/application-config` and `/user-info` — which every
   * deployment reaches — invalidate revoked ones.
   */
  invalidateCredentialOn401?: boolean;
}

export type UrlString =
  | string
  | URL
  | {
      path: string;
      base?: string;
      query: Record<string, string | number | boolean>;
    };

function applyApiHost(url: URL): URL {
  // Add a query param hint in preview environments
  const is_preview = ZE_IS_PREVIEW();
  const ze_api_endpoint_host = ZE_API_ENDPOINT_HOST();
  const zephyr_api_endpoint = ZEPHYR_API_ENDPOINT();

  if (is_preview && url.host === ze_api_endpoint_host) {
    url.searchParams.set('api_host', zephyr_api_endpoint);
  }

  return url;
}

/** Parses the URL string into a URL object */
export function parseUrl(urlStr: UrlString): URL {
  if (typeof urlStr === 'string') {
    return applyApiHost(new URL(urlStr));
  } else if (urlStr instanceof URL) {
    return applyApiHost(urlStr);
  } else {
    const url = new URL(urlStr.path, urlStr.base);

    for (const [key, value] of Object.entries(urlStr.query)) {
      url.searchParams.append(key, String(value));
    }

    return applyApiHost(url);
  }
}

/** Creates a redacted string of the response for logging */
function redactResponse(
  url: URL,
  options: RequestInit,
  data?: string | Buffer,
  response?: unknown,
  startTime = Date.now()
): string {
  return [
    `[${options.method || 'GET'}][${redactUrl(url)}]: ${Date.now() - startTime}ms`,
    data?.length ? ` - ${((data.length ?? 0) / 1024).toFixed(2)}kb` : '',
    response !== undefined ? `Response: ${redactString(String(response))}` : '',
    `Options: ${safeStringifyForLogging(options)}`,
  ].join('\n');
}

/** Main HTTP request function that handles the request and response */
export async function makeHttpRequest<T = void>(
  url: URL,
  options: HttpRequestOptions = {},
  data?: string | Buffer
): Promise<HttpResponse<T>> {
  const startTime = Date.now();
  const {
    credentialToken,
    deadlineMs,
    includeStatus,
    retries,
    invalidateCredentialOn401 = false,
    ...requestOptions
  } = options;

  try {
    // TODO(ZephyrCloudIO/zephyr-cloud-io#4595): propagate trace context (ST-16 OpenTelemetry).
    const init = {
      ...requestOptions,
      // TODO(ZephyrCloudIO/zephyr-cloud-io#4593): a typed body instead of a cast.
      body: data as BodyInit | null | undefined,
    };
    const response = await fetchWithRetries(url, init, retries, deadlineMs);

    const resText = await response.text();

    if (response.status === 401) {
      const authenticationError = new ZephyrError(ZeErrors.ERR_AUTH_ERROR, {
        message: 'The request authentication is invalid or expired.',
      });

      if (invalidateCredentialOn401) {
        try {
          await cleanTokens(credentialToken);
        } catch (error) {
          ze_log.error('Failed to remove rejected authentication credentials:', error);
        }
      }

      throw authenticationError;
    }

    if (response.status === 403) {
      // A permission profile refused the write: report the denied environments, not a
      // generic access error (ZephyrCloudIO/zephyr-cloud-io#4005).
      const denied = environmentDeniedError(safe_json_parse<unknown>(resText));
      if (denied) {
        throw denied;
      }

      // TODO(ZephyrCloudIO/zephyr-cloud-io#4593): read the Problem Details of other 403s.
      throw new ZephyrError(ZeErrors.ERR_AUTH_FORBIDDEN_ERROR, {
        message: 'The authenticated account does not have access to this target.',
      });
    }

    const message = redactResponse(url, requestOptions, data, resText, startTime);

    // Legacy routers can return a 200 with this sentinel. Preserve real error
    // statuses so a rejected signing request cannot trigger a file upload.
    if (response.status === 200 && resText.trim() === 'Not Implemented') {
      throw new ZephyrError(ZeErrors.ERR_UNKNOWN, {
        message: NOT_IMPLEMENTED_MESSAGE,
      });
    }

    // Log upload is itself triggered by logging, so tracing it would recurse.
    if (!url.pathname.endsWith(ze_api_gateway.logs)) {
      ze_log.http(message);
    }

    // Only parses data if reply content is json
    const resData = safe_json_parse<unknown>(resText) ?? resText;

    if (!response.status || response.status >= 300) {
      throw createHttpResponseError({
        status: response.status,
        url: redactUrl(url),
        content:
          typeof resData === 'string'
            ? redactString(resData)
            : safeStringifyForLogging(resData),
        method: requestOptions.method?.toUpperCase() ?? 'GET',
      });
    }

    // TODO(ZephyrCloudIO/zephyr-cloud-io#4593): parse with the caller's parser, not a
    // cast; wrap a thrown non-Error value.
    return includeStatus
      ? [true, null, resData as T, response.status]
      : [true, null, resData as T];
  } catch (error) {
    return [false, error as Error];
  }
}

/** Creates a request that returns a promise for the HTTP response */
export function makeRequest<T = void>(
  urlStr: UrlString,
  options: HttpRequestOptions = {},
  data?: string | Buffer
): Promise<HttpResponse<T>> {
  const url = parseUrl(urlStr);
  return makeHttpRequest<T>(url, options, data);
}

/** Transforms `Promise<HttpResponse<T>>` into `Promise<T>` */
export async function unwrapResponse<T>(response: Promise<HttpResponse<T>>): Promise<T> {
  const [ok, error, data] = await response;

  if (!ok) {
    throw error;
  }

  return data;
}
