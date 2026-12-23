import { isRecord, isUuid, readHttpUrl, readUuidRef, type Ref } from './printable';

/*
 * The output for an upload whose deploy waits for approval
 * (ZephyrCloudIO/zephyr-cloud-io#4849): the version is uploaded, and each environment
 * `outcome.pending` lists keeps its version until a profile Maintainer approves the
 * request. The build does not fail. The body comes from the network, so each entry is
 * checked one at a time: a bad entry is counted, not printed, and does not hide the
 * others. Approver names are never printed, because CI logs can be public.
 */

/** A pending deployment request the CLI can print and a script can read. */
export interface PendingApproval {
  /** The deployment request, so it can be approved or cancelled by id. */
  requestId: string;
  environment: Ref;
  /** Set when the environment follows a tag the upload moved. */
  viaTag?: Ref;
  /** Where the request is approved; null when the API has no dashboard URL. */
  url: string | null;
  /** Profile Maintainers who can approve, never the requester; null when unknown. */
  approvers: number | null;
}

/** What `outcome.pending` lists: readable requests, and how many were not. */
export interface PendingList {
  entries: PendingApproval[];
  unreadable: number;
}

/** The approver count from `approvers` and `moreApprovers`, or null when unknown. */
function readApprovers(value: unknown, more: unknown): number | null {
  if (!Array.isArray(value)) return null;
  const beyond =
    typeof more === 'number' && Number.isInteger(more) && more > 0 ? more : 0;
  return value.length + beyond;
}

/** The entry when its request and environment can be read; otherwise undefined. */
function readEntry(value: unknown): PendingApproval | undefined {
  if (!isRecord(value) || !isUuid(value['id'])) return undefined;
  const environment = readUuidRef(value['environment']);
  if (!environment) return undefined;
  const viaTag = readUuidRef(value['viaTag']);
  return {
    requestId: value['id'],
    environment,
    ...(viaTag ? { viaTag } : {}),
    url: readHttpUrl(value['url']) ?? null,
    approvers: readApprovers(value['approvers'], value['moreApprovers']),
  };
}

/**
 * The pending requests of an upload outcome from the network, checked one entry at a
 * time. Empty without `pending` (an older API, approvals off, or a denied deploy).
 */
export function readPendingList(outcome: unknown): PendingList {
  const list: PendingList = { entries: [], unreadable: 0 };
  const value = isRecord(outcome) ? outcome['pending'] : undefined;
  if (!Array.isArray(value)) return list;
  for (const item of value) {
    const entry = readEntry(item);
    if (entry) list.entries.push(entry);
    else list.unreadable += 1;
  }
  return list;
}

function environmentLine(entry: PendingApproval): string {
  const via = entry.viaTag ? ` (follows tag "${entry.viaTag.name}")` : '';
  const link = entry.url ?? 'open the environment in Zephyr';
  return `  ${entry.environment.name}${via}  pending approval  ${link}`;
}

function approverCount(entry: PendingApproval): string {
  if (entry.approvers === null) return `${entry.environment.name}: unknown`;
  if (entry.approvers === 0) {
    return `${entry.environment.name}: nobody else; ask an org admin`;
  }
  return `${entry.environment.name}: ${entry.approvers}`;
}

function approverLine(entries: PendingApproval[]): string {
  const counts = entries.map(approverCount).join(', ');
  return `  approvers: profile Maintainers (${counts}); see their names in Zephyr`;
}

/**
 * The pending block: the heading, a line per environment with the link to approve, how
 * many approvers each has, and a count of requests that could not be read.
 */
export function formatPendingApprovals(appName: string, list: PendingList): string {
  const waiting = list.entries.length + list.unreadable;
  const noun = waiting === 1 ? 'environment waits' : 'environments wait';
  const lines = [
    `Deploy pending approval for ${appName} (version uploaded; ${waiting} ${noun} for a profile Maintainer)`,
  ];
  lines.push(...list.entries.map(environmentLine));
  if (list.unreadable) {
    const more = list.entries.length ? 'more ' : '';
    const noun = list.unreadable === 1 ? 'environment' : 'environments';
    lines.push(
      `  ${list.unreadable} ${more}${noun}: details not available; see the application in Zephyr`
    );
  }
  if (list.entries.length) lines.push(approverLine(list.entries));
  return lines.join('\n');
}
