import type { DeploymentRequest } from 'zephyr-edge-contract';
import { isRecord, isUuid, readHttpUrl, readUuidRef, type Ref } from './printable';

/*
 * The output for an upload whose deploy waits for approval
 * (ZephyrCloudIO/zephyr-cloud-io#4849): the version is uploaded, and each environment
 * `outcome.pending` lists keeps its version until its deployment request has the
 * approvals it needs. The build does not fail. The body comes from the network, so each
 * entry is checked one at a time: a bad entry is counted, not printed, and does not hide
 * the others. Approver names are never printed, and the log of a public repository gets
 * `PUBLIC_PENDING_APPROVAL` instead: no names, counts or links.
 */

/**
 * A pending deployment request the CLI can print and a script can read: the members of
 * the contract's `DeploymentRequest` the CLI uses, with the approvers as a count.
 */
export interface PendingApproval {
  /** The deployment request, so it can be approved or cancelled by id. */
  requestId: DeploymentRequest['id'];
  environment: Pick<DeploymentRequest['environment'], 'id' | 'name'>;
  /** Set when the environment follows a tag the upload moved. */
  viaTag?: Ref;
  requiredApprovals: DeploymentRequest['requiredApprovals'];
  /** Where the request is approved; null when the API has no dashboard URL. */
  url: DeploymentRequest['url'];
  /** Profile Maintainers who can approve, never the requester; null when unknown. */
  approvers: number | null;
}

/** What `outcome.pending` lists: readable requests, and how many were not. */
export interface PendingList {
  entries: PendingApproval[];
  unreadable: number;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * The approver count from `approvers` and `moreApprovers`, or null when unknown: the API
 * sends null for both when it could not read them, and a count that cannot be read is
 * unknown too, never "nobody".
 */
function readApprovers(value: unknown, more: unknown): number | null {
  if (!Array.isArray(value) || !isCount(more)) return null;
  return value.length + more;
}

/**
 * The entry when its request, environment, tag and required approvals match the contract;
 * otherwise undefined, so a request the CLI cannot describe is counted, not
 * misdescribed.
 */
function readEntry(value: unknown): PendingApproval | undefined {
  if (!isRecord(value) || !isUuid(value['id'])) return undefined;
  const environment = readUuidRef(value['environment']);
  const viaTag = value['viaTag'] === null ? undefined : readUuidRef(value['viaTag']);
  const { requiredApprovals } = value;
  if (
    !environment ||
    (value['viaTag'] !== null && !viaTag) ||
    !isCount(requiredApprovals) ||
    requiredApprovals < 1
  ) {
    return undefined;
  }
  return {
    requestId: value['id'],
    environment,
    ...(viaTag ? { viaTag } : {}),
    requiredApprovals,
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
  const needs =
    entry.requiredApprovals === 1 ? '1 approval' : `${entry.requiredApprovals} approvals`;
  const link = entry.url ?? 'open the environment in Zephyr';
  return `  ${entry.environment.name}${via}  pending approval (needs ${needs})  ${link}`;
}

function approverCount(entry: PendingApproval): string {
  if (entry.approvers === null) return `${entry.environment.name}: unknown`;
  if (entry.approvers === 0) {
    return `${entry.environment.name}: nobody else can approve; ask an org admin to add a Maintainer`;
  }
  return `${entry.environment.name}: ${entry.approvers}`;
}

function approverLine(entries: PendingApproval[]): string {
  const counts = entries.map(approverCount).join(', ');
  return `  approvers: profile Maintainers (${counts}); see their names in Zephyr`;
}

/** The pending block where strangers can read the log (`mayBePublicCiLog`). */
export const PUBLIC_PENDING_APPROVAL = [
  'Deploy pending approval (version uploaded)',
  '  open Zephyr to review it; details are not printed where the log may be public',
].join('\n');

/**
 * The pending block: the heading, a line per environment with the link to approve, how
 * many approvers each has, and a count of requests that could not be read.
 */
export function formatPendingApprovals(appName: string, list: PendingList): string {
  const waiting = list.entries.length + list.unreadable;
  const noun = waiting === 1 ? 'environment waits' : 'environments wait';
  const lines = [
    `Deploy pending approval for ${appName} (version uploaded; ${waiting} ${noun} for approval)`,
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
