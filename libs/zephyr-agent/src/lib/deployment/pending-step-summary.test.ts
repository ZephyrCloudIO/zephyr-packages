import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import type { PendingApproval } from './deploy-pending';
import {
  formatPendingStepSummary,
  PUBLIC_PENDING_STEP_SUMMARY,
  writePendingStepSummary,
} from './pending-step-summary';

const url = 'https://app.zephyr-cloud.io/acme/shop/checkout-web/environments/production';

function entry(overrides: Partial<PendingApproval> = {}): PendingApproval {
  return {
    requestId: '0190a1b2-0000-7000-8000-000000000050',
    environment: { id: '0190a1b2-0000-7000-8000-000000000010', name: 'production' },
    requiredApprovals: 1,
    url,
    approvers: 2,
    ...overrides,
  };
}

function rows(entries: PendingApproval[]): string[] {
  return formatPendingStepSummary('shop', { entries, unreadable: 0 })
    .split('\n')
    .filter((line) => line.startsWith('| **'));
}

describe('formatPendingStepSummary', () => {
  it('names the app and links each waiting environment', () => {
    expect(formatPendingStepSummary('shop', { entries: [entry()], unreadable: 0 })).toBe(
      [
        '### ⏳ <code>shop</code>: deploy waiting for approval',
        '',
        'The version is uploaded. Each waiting environment keeps its current version until its deploy is approved.',
        '',
        '| Environment | Approvals needed | Who can approve | Link |',
        '| :-- | :-- | :-- | :-- |',
        `| **<code>production</code>** | 1 | 2 Maintainers | [Review and approve in Zephyr](${url}) |`,
      ].join('\n')
    );
  });

  it('says which tag the environment follows', () => {
    const viaTag = { id: '0190a1b2-0000-7000-8000-000000000030', name: 'latest' };

    expect(rows([entry({ viaTag })])[0]).toContain(
      '**<code>production</code>** (follows tag <code>latest</code>)'
    );
  });

  it('tells one approver, nobody and unknown apart', () => {
    const cells = rows([
      entry({ approvers: 1 }),
      entry({ approvers: 0 }),
      entry({ approvers: null }),
    ]).map((row) => row.split(' | ')[2]);

    expect(cells).toEqual([
      '1 Maintainer',
      'Nobody else; ask an org admin to add a Maintainer',
      'See Zephyr',
    ]);
  });

  it('says where to go when a request has no link', () => {
    expect(rows([entry({ url: null })])[0]).toContain(
      '| Open the environment in Zephyr |'
    );
  });

  it('counts requests that could not be read, with and without readable ones', () => {
    expect(
      formatPendingStepSummary('shop', { entries: [entry()], unreadable: 1 })
    ).toMatch(/\n\n1 more environment is waiting, but the details are not available\./);
    const none = formatPendingStepSummary('shop', { entries: [], unreadable: 2 });
    expect(none).toContain('\n\n2 environments are waiting');
    expect(none).not.toContain('| Environment |');
  });

  it('shows a name as text, so it cannot add a cell, a link or HTML', () => {
    const name = 'a|b [x](https://evil.test) <img src=x> @team `c`';
    const [row] = rows([entry({ environment: { id: 'x', name } })]);

    expect(row).toContain(
      '**<code>a\\|b \\[x\\]\\(https\\://evil\\.test\\) &lt;img src=x&gt; @<!-- -->team \\`c\\`</code>**'
    );
  });

  it.each([
    ['a mention', '@octocat', '@<!-- -->octocat'],
    ['an e-mail', 'a@b.co', 'a@<!-- -->b\\.co'],
    ['a pull request', 'owner/repo#1', 'owner/repo\\#1'],
    ['math', '$x$', '\\$x\\$'],
    ['an emoji code', ':tada:', '\\:tada\\:'],
  ])(
    'keeps GitHub from rendering %s in an environment, tag or app name',
    (_, name, shown) => {
      const viaTag = { id: 'y', name };
      const text = formatPendingStepSummary(name, {
        entries: [entry({ environment: { id: 'x', name }, viaTag })],
        unreadable: 0,
      });

      expect(text.split(`<code>${shown}</code>`)).toHaveLength(4);
    }
  );

  it('keeps a link in its cell when the URL has Markdown characters', () => {
    const [row] = rows([entry({ url: 'https://a.test/x)|(y?q=<z>' })]);

    expect(row).toContain('(https://a.test/x%29%7C%28y?q=%3Cz%3E) |');
  });

  it('keeps GitHub from reading an entity in the URL', () => {
    const [row] = rows([entry({ url: 'https://a.test/x?filter=one&copy;two' })]);

    expect(row).toContain('(https://a.test/x?filter=one&amp;copy;two) |');
  });
});

describe('writePendingStepSummary', () => {
  const before = process.env['GITHUB_STEP_SUMMARY'];
  let directory: string;
  let file: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'ze-step-summary-'));
    file = join(directory, 'summary.md');
    process.env['GITHUB_STEP_SUMMARY'] = file;
  });

  afterEach(() => {
    if (before === undefined) delete process.env['GITHUB_STEP_SUMMARY'];
    else process.env['GITHUB_STEP_SUMMARY'] = before;
    rmSync(directory, { recursive: true, force: true });
  });

  it('adds a section per upload after what the step already wrote', () => {
    writeFileSync(file, 'earlier output');

    writePendingStepSummary('shop', { entries: [entry()], unreadable: 0 }, false);
    writePendingStepSummary('cart', { entries: [entry()], unreadable: 0 }, false);

    const text = readFileSync(file, 'utf8');
    expect(text).toMatch(/^earlier output\n\n### ⏳ <code>shop<\/code>: /);
    expect(text).toMatch(/\|\n\n\n### ⏳ <code>cart<\/code>: /);
  });

  it.each([false, true])(
    'keeps its heading out of HTML the step left open-ended (public: %s)',
    (mayBePublic) => {
      writeFileSync(file, '<details>earlier</details>');

      writePendingStepSummary('shop', { entries: [entry()], unreadable: 0 }, mayBePublic);

      expect(readFileSync(file, 'utf8')).toMatch(/<\/details>\n\n### ⏳ /);
    }
  );

  it('writes one section without names, counts or links where the page may be public', () => {
    writePendingStepSummary('shop', { entries: [entry()], unreadable: 0 }, true);
    writePendingStepSummary('cart', { entries: [entry()], unreadable: 1 }, true);

    const text = readFileSync(file, 'utf8');
    expect(text).toBe(`\n\n${PUBLIC_PENDING_STEP_SUMMARY}\n`);
    expect(text).not.toMatch(/shop|cart|production|Maintainer|http|\d/);
  });

  it('writes nothing when no environment waits', () => {
    writeFileSync(file, '');

    writePendingStepSummary('shop', { entries: [], unreadable: 0 }, false);

    expect(readFileSync(file, 'utf8')).toBe('');
  });

  it('does nothing outside GitHub Actions', () => {
    delete process.env['GITHUB_STEP_SUMMARY'];

    expect(() =>
      writePendingStepSummary('shop', { entries: [entry()], unreadable: 0 }, false)
    ).not.toThrow();
  });

  it('does not fail the build when the summary cannot be written', () => {
    process.env['GITHUB_STEP_SUMMARY'] = join(directory, 'missing', 'summary.md');

    expect(() =>
      writePendingStepSummary('shop', { entries: [entry()], unreadable: 0 }, false)
    ).not.toThrow();
  });
});
