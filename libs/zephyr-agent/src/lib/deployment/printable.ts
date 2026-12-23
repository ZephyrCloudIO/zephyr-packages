/*
 * Values from the network that the CLI prints: an id, a name, a URL. Each is checked
 * before it is used, and printed text has its control characters replaced, so a name
 * cannot add lines to a CI log or run a workflow command. Shared by the deploy outcome
 * readers (`deploy-denied`, `deploy-pending`).
 */

/** An id and a display name: an environment, profile or tag. */
export interface Ref {
  id: string;
  name: string;
}

/**
 * A uuid-shaped id (8-4-4-4-12 hex), without a version or variant check: the id format of
 * the environments, profiles, tags, contacts and requests in these bodies (ST-27
 * Identifiers). The API checks the stricter RFC 9562 form.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/**
 * C0 and C1 control characters (including newline and escape), line and paragraph
 * separators, and bidirectional controls that can reorder a printed line.
 */
const CONTROL_CHARACTERS =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g;

/**
 * A non-empty string from the network, safe to print on one line of a CI log: control
 * characters are replaced, and workflow command markers are broken, so a name cannot run
 * a GitHub Actions command (`::` at the start of a trimmed line, `##[` anywhere).
 */
export function printable(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value
    .replace(CONTROL_CHARACTERS, ' ')
    .replace(/::/g, ': :')
    .replace(/##\[/g, '## [')
    .trim();
  return text || undefined;
}

/**
 * The value when it is an http(s) URL safe to print unchanged after other text on a line;
 * otherwise undefined. `URL.canParse` accepts a newline or an escape inside a path, so a
 * URL with a control character, or with the `##[` marker a GitHub Actions runner reads
 * anywhere in a line, is dropped, not repaired. `::` stays: it is only a command at the
 * start of a line, and an IPv6 host needs it.
 */
export function readHttpUrl(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    new RegExp(CONTROL_CHARACTERS.source).test(value) ||
    value.includes('##[') ||
    !URL.canParse(value)
  ) {
    return undefined;
  }
  const { protocol } = new URL(value);
  return protocol === 'https:' || protocol === 'http:' ? value : undefined;
}

export function readUuidRef(value: unknown): Ref | undefined {
  if (!isRecord(value) || !isUuid(value['id'])) return undefined;
  const name = printable(value['name']);
  return name ? { id: value['id'], name } : undefined;
}
