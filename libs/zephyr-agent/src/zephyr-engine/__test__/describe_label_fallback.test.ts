import { describe, expect, it } from '@rstest/core';

import { describeLabelFallback } from '../describe_label_fallback';

type Resolved = Parameters<typeof describeLabelFallback>[0]['resolved'];

const defaultEnv = { entity_type: 'environment', entity_name: 'production' } as const;

function describeFor(
  selector: string,
  resolved: Resolved = defaultEnv,
  declared = true
): string | undefined {
  return describeLabelFallback({
    dependency: 'cache-test-mini',
    selector,
    declared,
    target: 'ios',
    resolved,
  });
}

describe('describeLabelFallback', () => {
  it('warns when a declared label resolves to a different environment', () => {
    const message = describeFor('DEMO');

    expect(message).toContain('"cache-test-mini"');
    expect(message).toContain('requested "DEMO"');
    expect(message).toContain('target "ios"');
    expect(message).toContain('resolved to environment "production"');
  });

  it('warns for an undeclared zephyr:app@label selector and strips its prefix', () => {
    expect(describeFor('zephyr:cache-test-mini@DEMO', defaultEnv, false)).toContain(
      'requested "DEMO"'
    );
    expect(
      describeFor(
        'zephyr:cache-test-mini@DEMO',
        { entity_type: 'tag', entity_name: 'DEMO' },
        false
      )
    ).toBeUndefined();
  });

  it.each([
    'remote@http://localhost:3001/remoteEntry.js',
    'remote',
    '{"external":"https://remote.example/remoteEntry.js"}',
  ])('stays quiet for the plain Module Federation remote %s', (selector) => {
    expect(describeFor(selector, defaultEnv, false)).toBeUndefined();
  });

  it('stays quiet when the label matched', () => {
    expect(
      describeFor('DEMO', { entity_type: 'environment', entity_name: 'DEMO' })
    ).toBeUndefined();
    expect(
      describeFor('dev-ios', { entity_type: 'tag', entity_name: 'dev-ios' })
    ).toBeUndefined();
  });

  it.each(['*', 'workspace:*', 'zephyr:cache-test-mini@workspace:*'])(
    'stays quiet for %s, whose default-environment fallback is intended',
    (selector) => {
      expect(describeFor(selector)).toBeUndefined();
    }
  );

  it('stays quiet when the selector resolved to a version', () => {
    expect(describeFor('^1.0.0', { entity_type: 'version', entity_name: null })).toBe(
      undefined
    );
  });

  it('stays quiet when an older resolver omits entity_name', () => {
    expect(describeFor('DEMO', {})).toBeUndefined();
  });
});
