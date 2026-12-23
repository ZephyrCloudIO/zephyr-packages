import { describe, expect, it } from '@rstest/core';
import { formatPendingApprovals, readPendingList } from './deploy-pending';

const ids = {
  request: '0190a1b2-0000-7000-8000-000000000050',
  request2: '0190a1b2-0000-7000-8000-000000000051',
  prod: '0190a1b2-0000-7000-8000-000000000010',
  staging: '0190a1b2-0000-7000-8000-000000000011',
  tag: '0190a1b2-0000-7000-8000-000000000030',
  approver1: '0190a1b2-0000-7000-8000-000000000041',
  approver2: '0190a1b2-0000-7000-8000-000000000042',
};

const url = 'https://app.zephyr-cloud.io/acme/shop/checkout-web/environments/production';

/** An upload `outcome.pending` entry as the API sends it: approver ids only. */
function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ids.request,
    status: 'pending',
    environment: { id: ids.prod, name: 'production', type: 'production' },
    viaTag: null,
    requiredApprovals: 1,
    url,
    approvers: [{ id: ids.approver1 }, { id: ids.approver2 }],
    moreApprovers: 1,
    ...overrides,
  };
}

function pendingText(pending: unknown): string {
  return formatPendingApprovals('checkout-web', readPendingList({ pending }));
}

describe('readPendingList', () => {
  it('reads the request id, environment, link and approver count', () => {
    expect(readPendingList({ pending: [request()] })).toEqual({
      entries: [
        {
          requestId: ids.request,
          environment: { id: ids.prod, name: 'production' },
          url,
          approvers: 3,
        },
      ],
      unreadable: 0,
    });
  });

  it('is empty without pending: an older API, approvals off, or a denied deploy', () => {
    expect(readPendingList(undefined)).toEqual({ entries: [], unreadable: 0 });
    expect(readPendingList({ result: 'deployed', denied: [] })).toEqual({
      entries: [],
      unreadable: 0,
    });
    expect(readPendingList({ pending: [] })).toEqual({ entries: [], unreadable: 0 });
    expect(readPendingList({ pending: 'yes' })).toEqual({ entries: [], unreadable: 0 });
  });

  it('counts a request without a readable id or environment instead of hiding the others', () => {
    const list = readPendingList({
      pending: [
        request({ id: 'not-a-uuid' }),
        null,
        request({ environment: { id: ids.staging } }),
        request({ id: ids.request2, environment: { id: ids.staging, name: 'staging' } }),
      ],
    });

    expect(list.unreadable).toBe(3);
    expect(list.entries.map((entry) => entry.environment.name)).toEqual(['staging']);
  });

  it('keeps the tag the environment follows', () => {
    const [entry] = readPendingList({
      pending: [request({ viaTag: { id: ids.tag, name: 'latest' } })],
    }).entries;

    expect(entry?.viaTag).toEqual({ id: ids.tag, name: 'latest' });
  });

  it('drops a link that is not an http(s) URL', () => {
    const links = ['javascript:alert(1)', 'not a url', null, 7].map(
      (link) => readPendingList({ pending: [request({ url: link })] }).entries[0]?.url
    );

    expect(links).toEqual([null, null, null, null]);
  });

  it('tells unknown approvers from nobody, and ignores a bad moreApprovers', () => {
    const counts = [
      { approvers: null, moreApprovers: null },
      { approvers: [], moreApprovers: 0 },
      { approvers: [{ id: ids.approver1 }], moreApprovers: -1 },
      { approvers: [{ id: ids.approver1 }], moreApprovers: 'many' },
    ].map(
      (fields) => readPendingList({ pending: [request(fields)] }).entries[0]?.approvers
    );

    expect(counts).toEqual([null, 0, 1, 1]);
  });
});

describe('formatPendingApprovals', () => {
  it('names the app, each environment with "pending approval" and its link, and the approvers', () => {
    expect(
      pendingText([
        request(),
        request({
          id: ids.request2,
          environment: { id: ids.staging, name: 'staging', type: 'staging' },
          viaTag: { id: ids.tag, name: 'latest' },
          url: `${url.replace('production', 'staging')}`,
          approvers: [{ id: ids.approver1 }],
          moreApprovers: 0,
        }),
      ])
    ).toBe(
      [
        'Deploy pending approval for checkout-web (version uploaded; 2 environments wait for a profile Maintainer)',
        `  production  pending approval  ${url}`,
        `  staging (follows tag "latest")  pending approval  ${url.replace('production', 'staging')}`,
        '  approvers: profile Maintainers (production: 3, staging: 1); see their names in Zephyr',
      ].join('\n')
    );
  });

  it('says where to go without a link, and whom to ask without approvers', () => {
    expect(pendingText([request({ url: null, approvers: [], moreApprovers: 0 })])).toBe(
      [
        'Deploy pending approval for checkout-web (version uploaded; 1 environment waits for a profile Maintainer)',
        '  production  pending approval  open the environment in Zephyr',
        '  approvers: profile Maintainers (production: nobody else; ask an org admin); see their names in Zephyr',
      ].join('\n')
    );
  });

  it('says unknown when the approvers could not be read', () => {
    expect(pendingText([request({ approvers: null, moreApprovers: null })])).toContain(
      '  approvers: profile Maintainers (production: unknown); see their names in Zephyr'
    );
  });

  it('counts the requests it could not read', () => {
    expect(pendingText([request(), null])).toContain(
      '  1 more environment: details not available; see the application in Zephyr'
    );
    expect(pendingText([null, 'x'])).toBe(
      [
        'Deploy pending approval for checkout-web (version uploaded; 2 environments wait for a profile Maintainer)',
        '  2 environments: details not available; see the application in Zephyr',
      ].join('\n')
    );
  });

  it('never prints approver names, also when the body still has them', () => {
    const text = pendingText([
      request({ approvers: [{ id: ids.approver1, name: 'Alex Kim' }], moreApprovers: 0 }),
    ]);

    expect(text).not.toContain('Alex Kim');
    expect(text).toContain('(production: 1)');
  });

  it('replaces control characters and breaks workflow commands in names', () => {
    const text = pendingText([
      request({
        environment: {
          id: ids.prod,
          name: 'prod\n::error::fake\u001b[31m',
          type: 'production',
        },
        viaTag: { id: ids.tag, name: '##[warning]tag' },
      }),
    ]);

    expect(text).toContain(
      '  prod : :error: :fake [31m (follows tag "## [warning]tag")  pending approval'
    );
    expect(text.split('\n').some((line) => line.trimStart().startsWith('::'))).toBe(
      false
    );
    expect(text).not.toContain('\u001b');
    expect(text).not.toContain('##[');
  });

  it('keeps the link as the API sent it', () => {
    const text = pendingText([
      request({ url: 'https://app.zephyr-cloud.io/a/b?c=1&d=2#e' }),
    ]);

    expect(text).toContain(
      '  pending approval  https://app.zephyr-cloud.io/a/b?c=1&d=2#e'
    );
  });
});
