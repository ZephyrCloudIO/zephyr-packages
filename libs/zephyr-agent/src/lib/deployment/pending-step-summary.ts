import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { ze_log } from '../logging';
import type { PendingApproval, PendingList } from './deploy-pending';

/*
 * The GitHub Actions run summary for a deploy that waits for approval
 * (ZephyrCloudIO/zephyr-packages#692): the same requests the build log prints, on the
 * run page, with a link to approve each. The runner renders the file as Markdown, so
 * names are escaped. The run page of a public repository gets no names, counts or links.
 * A summary that cannot be written never fails the build: the log says the same.
 */

/** Characters Markdown gives a meaning inside a line or a table cell. */
const MARKDOWN = /[\\`*_{}[\]()#+!|~$:@.-]/g;

/**
 * The text shown as it is, never read as Markdown or HTML. Escaping alone is not enough:
 * GitHub links mentions, e-mails and `owner/repo#1`, and renders math and emoji, on the
 * finished text. It skips most of that inside `<code>`; the comment after `@` stops the
 * e-mail link.
 */
function plain(text: string): string {
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(MARKDOWN, '\\$&')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\\@/g, '@<!-- -->');
  return `<code>${escaped}</code>`;
}

/**
 * The URL as a Markdown link target: it cannot end the link or the table cell, and
 * `&copy` in a query is not read as an HTML entity.
 */
function linkTarget(url: string): string {
  return new URL(url).href
    .replace(
      /[()<>|\\]/g,
      (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
    )
    .replace(/&/g, '&amp;');
}

function approversCell({ approvers }: PendingApproval): string {
  if (approvers === null) return 'See Zephyr';
  if (approvers === 0) return 'Nobody else; ask an org admin to add a Maintainer';
  return approvers === 1 ? '1 Maintainer' : `${approvers} Maintainers`;
}

function environmentRow(entry: PendingApproval): string {
  const via = entry.viaTag ? ` (follows tag ${plain(entry.viaTag.name)})` : '';
  const link = entry.url
    ? `[Review and approve in Zephyr](${linkTarget(entry.url)})`
    : 'Open the environment in Zephyr';
  return `| **${plain(entry.environment.name)}**${via} | ${entry.requiredApprovals} | ${approversCell(entry)} | ${link} |`;
}

/** The summary section of one app: a row per waiting environment with its link. */
export function formatPendingStepSummary(appName: string, list: PendingList): string {
  const lines = [
    `### ⏳ ${plain(appName)}: deploy waiting for approval`,
    '',
    'The version is uploaded. Each waiting environment keeps its current version until its deploy is approved.',
  ];
  if (list.entries.length) {
    lines.push(
      '',
      '| Environment | Approvals needed | Who can approve | Link |',
      '| :-- | :-- | :-- | :-- |',
      ...list.entries.map(environmentRow)
    );
  }
  if (list.unreadable) {
    const more = list.entries.length ? ' more' : '';
    const noun = list.unreadable === 1 ? 'environment is' : 'environments are';
    lines.push(
      '',
      `${list.unreadable}${more} ${noun} waiting, but the details are not available. See the application in Zephyr.`
    );
  }
  return lines.join('\n');
}

/** The section where strangers can open the run page (`mayBePublicCiLog`). */
export const PUBLIC_PENDING_STEP_SUMMARY = [
  '### ⏳ Deploy waiting for approval',
  '',
  'The version is uploaded. Open Zephyr to review it. Details are not shown where the run page may be public.',
].join('\n');

/** Starts with a blank line: without one, HTML the step wrote before takes in the heading. */
function append(file: string, section: string): void {
  appendFileSync(file, `\n\n${section}\n`, 'utf8');
}

function has(file: string, section: string): boolean {
  return existsSync(file) && readFileSync(file, 'utf8').includes(section);
}

/**
 * Adds the section to the run summary when an environment waits and the job has one
 * (`GITHUB_STEP_SUMMARY`). Each upload adds its own section; the public one names no app,
 * so a step gets it once.
 */
export function writePendingStepSummary(
  appName: string,
  list: PendingList,
  mayBePublic: boolean
): void {
  const file = process.env['GITHUB_STEP_SUMMARY'];
  if (!file || !(list.entries.length + list.unreadable)) return;
  try {
    if (!mayBePublic) append(file, formatPendingStepSummary(appName, list));
    else if (!has(file, PUBLIC_PENDING_STEP_SUMMARY)) {
      append(file, PUBLIC_PENDING_STEP_SUMMARY);
    }
  } catch (error) {
    ze_log.upload('Could not write the pending approvals to the run summary', error);
  }
}
