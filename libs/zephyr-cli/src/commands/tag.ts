import {
  evictRejectedCiAccessToken,
  getToken,
  redactString,
  ZeErrors,
  ZephyrError,
} from 'zephyr-agent';
import { ZEPHYR_API_ENDPOINT } from 'zephyr-edge-contract';

export const TAG_REQUEST_TIMEOUT_MS = 30_000;

const TAG_NAME_PATTERN = /^eph-pr-[1-9][0-9]{0,8}$/;
const UID_PART_PATTERN = /^[a-z0-9-]+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOSTNAME_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const RETRY_LATER_STATUSES = new Set([408, 425, 429]);
const MAX_CONTENT_LENGTH = 500;

export interface TagIdentity {
  name: string;
  applicationUid: string;
  branch: string;
}

export interface TagDeleteOptions extends TagIdentity {
  id: string;
}

export interface TagEnsureResult {
  id: string;
  name: string;
  url: string;
  created: boolean;
}

export interface TagDeleteResult {
  id: string;
  name: string;
  deleted: boolean;
}

interface ApplicationPath {
  organization: string;
  project: string;
  application: string;
}

type Fields = Readonly<Record<string, unknown>>;

export function isValidTagName(name: string): boolean {
  return TAG_NAME_PATTERN.test(name);
}

export function isValidTagId(id: string): boolean {
  return UUID_PATTERN.test(id);
}

export function parseApplicationUid(uid: string): ApplicationPath {
  const parts = uid.split('.');
  if (parts.length !== 3 || !parts.every((part) => UID_PART_PATTERN.test(part))) {
    throw new Error(
      `--app must be an application UID such as host.example-repo.example-org (lowercase <app>.<repo>.<org>), got "${uid}".`
    );
  }
  const [application, project, organization] = parts;
  return { application, project, organization };
}

function isHttpsOrigin(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' && url.origin === value && HOSTNAME_PATTERN.test(url.host)
    );
  } catch {
    return false;
  }
}

function tagEndpoint(identity: TagIdentity): URL {
  const { organization, project, application } = parseApplicationUid(
    identity.applicationUid
  );
  const endpoint = ZEPHYR_API_ENDPOINT();
  let base: URL;
  try {
    base = new URL(endpoint.endsWith('/') ? endpoint : `${endpoint}/`);
  } catch {
    throw new Error(`ZE_API must be an http or https URL, got "${endpoint}".`);
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error(`ZE_API must be an http or https URL, got "${endpoint}".`);
  }
  const path = [
    'v2',
    'application',
    organization,
    project,
    application,
    'ci-preview-tags',
    identity.name,
  ]
    .map(encodeURIComponent)
    .join('/');
  return new URL(path, base);
}

async function ciAccessToken(): Promise<string> {
  if (!process.env['ZE_CI_TOKEN']?.trim()) {
    throw new Error(
      'ze-cli tag authenticates only with ZE_CI_TOKEN, which is not set. Run it in CI with the ZE_CI_TOKEN secret.'
    );
  }
  if (process.env['ZE_SECRET_TOKEN']?.trim()) {
    throw new Error(
      'ze-cli tag authenticates only with ZE_CI_TOKEN. Unset ZE_SECRET_TOKEN for this command.'
    );
  }
  const token = await getToken();
  if (!token) {
    throw new Error('ZE_CI_TOKEN could not be exchanged for a Zephyr access token.');
  }
  return token;
}

function responseError(method: string, url: URL, status: number, text: string): Error {
  let message: unknown;
  try {
    message = (JSON.parse(text) as Fields | null)?.['message'];
  } catch {
    message = undefined;
  }
  const content = redactString(
    (typeof message === 'string' && message ? message : text).slice(0, MAX_CONTENT_LENGTH)
  );
  const request = `${method} ${url.href}`;
  if (status === 401) {
    return new ZephyrError(ZeErrors.ERR_AUTH_ERROR, {
      message: `Zephyr rejected the token (HTTP 401) for ${request}. ${content}`,
    });
  }
  if (status === 403) {
    return new ZephyrError(ZeErrors.ERR_AUTH_FORBIDDEN_ERROR, {
      message: `HTTP 403 for ${request}. ${content}`,
    });
  }
  if (status >= 500 || RETRY_LATER_STATUSES.has(status)) {
    return new ZephyrError(ZeErrors.ERR_ZEPHYR_UNREACHABLE, {
      method,
      url: url.href,
      detail: `HTTP ${status}`,
      hint: 'Zephyr could not handle the request. Try again later.',
    });
  }
  return new ZephyrError(ZeErrors.ERR_HTTP_ERROR, {
    method,
    url: url.href,
    status,
    content:
      status === 404
        ? `${content}\nThe application does not exist, or this Zephyr API does not support CI preview tags yet.`
        : content,
  });
}

function malformedResponse(method: string, url: URL): Error {
  return new ZephyrError(ZeErrors.ERR_HTTP_ERROR, {
    method,
    url: url.href,
    status: 200,
    content: 'The response is not a CI preview tag result.',
  });
}

async function send(
  method: 'PUT' | 'DELETE',
  identity: TagIdentity,
  body: Fields
): Promise<{ url: URL; value: Fields }> {
  const url = tagEndpoint(identity);
  const token = await ciAccessToken();
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(TAG_REQUEST_TIMEOUT_MS),
    });
    if (response.status === 401) {
      await evictRejectedCiAccessToken(token);
    }
    text = await response.text();
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new ZephyrError(ZeErrors.ERR_ZEPHYR_UNREACHABLE, {
      method,
      url: url.href,
      detail: timedOut
        ? `no response within ${TAG_REQUEST_TIMEOUT_MS} ms`
        : 'network error',
      hint: 'Check the network and the ZE_API value, then try again.',
      cause: error,
    });
  }
  if (response.status !== 200) throw responseError(method, url, response.status, text);
  let value: unknown;
  try {
    value = (JSON.parse(text) as Fields | null)?.['value'];
  } catch {
    throw malformedResponse(method, url);
  }
  if (typeof value !== 'object' || value === null) throw malformedResponse(method, url);
  return { url, value: value as Fields };
}

/**
 * Asks Zephyr for the unlocked CI preview tag `name` that follows the CI builds of
 * `branch`. Zephyr creates it when it is missing and refuses a tag with other rules.
 */
export async function ensureTagCommand(identity: TagIdentity): Promise<TagEnsureResult> {
  const { url, value } = await send('PUT', identity, { branch: identity.branch });
  const { id, name, url: tagUrl, created } = value;
  if (
    typeof id !== 'string' ||
    !isValidTagId(id) ||
    name !== identity.name ||
    !isHttpsOrigin(tagUrl) ||
    typeof created !== 'boolean'
  ) {
    throw malformedResponse('PUT', url);
  }
  return { id, name, url: tagUrl, created };
}

/**
 * Asks Zephyr to delete the CI preview tag `name` only while it still has `id` and the CI
 * preview rules for `branch`. A tag that is already gone is not an error.
 */
export async function deleteTagCommand(
  options: TagDeleteOptions
): Promise<TagDeleteResult> {
  const { url, value } = await send('DELETE', options, {
    branch: options.branch,
    id: options.id,
  });
  const { id, name, deleted } = value;
  if (id !== options.id || name !== options.name || typeof deleted !== 'boolean') {
    throw malformedResponse('DELETE', url);
  }
  return { id, name, deleted };
}
