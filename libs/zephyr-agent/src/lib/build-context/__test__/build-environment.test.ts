import { afterEach, describe, expect, it } from '@rstest/core';
import { resolveBuildEnvironment } from '../build-environment';

describe('resolveBuildEnvironment', () => {
  const originalZeEnv = process.env['ZE_ENV'];

  afterEach(() => {
    if (originalZeEnv === undefined) delete process.env['ZE_ENV'];
    else process.env['ZE_ENV'] = originalZeEnv;
  });

  it('labels the build with the config environment for the build target', () => {
    delete process.env['ZE_ENV'];
    const config = { environment: 'production-${target}' };

    expect(resolveBuildEnvironment(config, 'ios')).toEqual({
      name: 'production-ios',
      source: 'zephyr.config',
    });
    expect(resolveBuildEnvironment(config, 'android')?.name).toBe('production-android');
    expect(resolveBuildEnvironment({ environment: 'staging' }, 'web')?.name).toBe(
      'staging'
    );
  });

  it('lets a non-empty ZE_ENV win, used as set', () => {
    process.env['ZE_ENV'] = 'qa-${target}';

    expect(
      resolveBuildEnvironment({ environment: 'production-${target}' }, 'ios')
    ).toEqual({ name: 'qa-${target}', source: 'ZE_ENV' });
    expect(resolveBuildEnvironment({}, 'ios')).toEqual({
      name: 'qa-${target}',
      source: 'ZE_ENV',
    });
  });

  it('falls back to the config when ZE_ENV is empty or blank', () => {
    for (const value of ['', '  ']) {
      process.env['ZE_ENV'] = value;
      expect(
        resolveBuildEnvironment({ environment: 'production-${target}' }, 'ios')?.source
      ).toBe('zephyr.config');
    }
  });

  it('has no environment when neither ZE_ENV nor the config sets one', () => {
    delete process.env['ZE_ENV'];
    expect(resolveBuildEnvironment({}, 'ios')).toBeUndefined();
  });
});
