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
  it('reads the request id, environment, required approvals, link and approver count', () => {
    expect(readPendingList({ pending: [request()] })).toEqual({
      entries: [
        {
          requestId: ids.request,
          environment: { id: ids.prod, name: 'production' },
          requiredApprovals: 1,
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

  it.each([
    ['is not an object', null],
    ['has no uuid id', request({ id: 'not-a-uuid' })],
    ['has an environment without a name', request({ environment: { id: ids.staging } })],
    ['has a malformed tag', request({ viaTag: { id: 'tag' } })],
    ['has no required approvals', request({ requiredApprovals: undefined })],
    ['needs zero approvals', request({ requiredApprovals: 0 })],
    ['needs a fraction of an approval', request({ requiredApprovals: 1.5 })],
  ])('counts a request that %s instead of hiding the others', (_label, bad) => {
    const list = readPendingList({
      pending: [
        bad,
        request({ id: ids.request2, environment: { id: ids.staging, name: 'staging' } }),
      ],
    });

    expect(list.unreadable).toBe(1);
    expect(list.entries.map((entry) => entry.environment.name)).toEqual(['staging']);
  });

  it('keeps the tag the environment follows', () => {
    const [entry] = readPendingList({
      pending: [request({ viaTag: { id: ids.tag, name: 'latest' } })],
    }).entries;

    expect(entry?.viaTag).toEqual({ id: ids.tag, name: 'latest' });
  });

  it('keeps a link whose host is an IPv6 address', () => {
    const [entry] = readPendingList({
      pending: [request({ url: 'http://[::1]:8787/v1/environments/x' })],
    }).entries;

    expect(entry?.url).toBe('http://[::1]:8787/v1/environments/x');
  });

  it('drops a link that is not an http(s) URL, or that cannot be printed as it is', () => {
    const links = [
      'javascript:alert(1)',
      'not a url',
      null,
      7,
      'https://a.b/x\n::error::y',
      'https://a.b/x\u001b[31m',
      'https://a.b/x##[error]y',
    ].map(
      (link) => readPendingList({ pending: [request({ url: link })] }).entries[0]?.url
    );

    expect(links).toEqual([null, null, null, null, null, null, null]);
  });

  it('tells unknown approvers from nobody, and treats a bad moreApprovers as unknown', () => {
    const counts = [
      { approvers: null, moreApprovers: null },
      { approvers: [], moreApprovers: 0 },
      { approvers: [{ id: ids.approver1 }], moreApprovers: 2 },
      { approvers: [], moreApprovers: null },
      { approvers: [{ id: ids.approver1 }], moreApprovers: -1 },
      { approvers: [{ id: ids.approver1 }], moreApprovers: 'many' },
    ].map(
      (fields) => readPendingList({ pending: [request(fields)] }).entries[0]?.approvers
    );

    expect(counts).toEqual([null, 0, 3, null, null, null]);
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
          requiredApprovals: 2,
          url: `${url.replace('production', 'staging')}`,
          approvers: [{ id: ids.approver1 }],
          moreApprovers: 0,
        }),
      ])
    ).toBe(
      [
        'Deploy pending approval for checkout-web (version uploaded; 2 environments wait for approval)',
        `  production  pending approval (needs 1 approval)  ${url}`,
        `  staging (follows tag "latest")  pending approval (needs 2 approvals)  ${url.replace('production', 'staging')}`,
        '  approvers: profile Maintainers (production: 3, staging: 1); see their names in Zephyr',
      ].join('\n')
    );
  });

  it('says where to go without a link, and whom to ask without approvers', () => {
    expect(pendingText([request({ url: null, approvers: [], moreApprovers: 0 })])).toBe(
      [
        'Deploy pending approval for checkout-web (version uploaded; 1 environment waits for approval)',
        '  production  pending approval (needs 1 approval)  open the environment in Zephyr',
        '  approvers: profile Maintainers (production: nobody else can approve; ask an org admin to add a Maintainer); see their names in Zephyr',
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
        'Deploy pending approval for checkout-web (version uploaded; 2 environments wait for approval)',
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

  it('prints a link with a query and fragment as the API sent it', () => {
    const text = pendingText([
      request({ url: 'https://app.zephyr-cloud.io/a/b?c=1&d=2#e' }),
    ]);

    expect(text).toContain(
      '  pending approval (needs 1 approval)  https://app.zephyr-cloud.io/a/b?c=1&d=2#e'
    );
  });

  it('never lets a link add a line to the CI log', () => {
    const text = pendingText([request({ url: 'https://a.b/x\n::error::y' })]);

    expect(text).toContain(
      '  pending approval (needs 1 approval)  open the environment in Zephyr'
    );
    expect(text.split('\n').some((line) => line.trimStart().startsWith('::'))).toBe(
      false
    );
  });
});
