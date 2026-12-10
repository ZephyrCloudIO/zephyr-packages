import { afterEach, describe, expect, it } from '@rstest/core';
import { resolveBuildEnv } from '../build-env';

describe('resolveBuildEnv', () => {
  const originalZeEnv = process.env['ZE_ENV'];

  afterEach(() => {
    if (originalZeEnv === undefined) delete process.env['ZE_ENV'];
    else process.env['ZE_ENV'] = originalZeEnv;
  });

  it('labels the build with the config Build Env for the build target', () => {
    delete process.env['ZE_ENV'];
    const config = { buildEnv: 'production-${target}' };

    expect(resolveBuildEnv(config, 'ios')).toEqual({
      name: 'production-ios',
      source: 'zephyr.config',
    });
    expect(resolveBuildEnv(config, 'android')?.name).toBe('production-android');
    expect(resolveBuildEnv({ buildEnv: 'staging' }, 'web')?.name).toBe('staging');
  });

  it('lets a non-empty ZE_ENV win, used as set', () => {
    process.env['ZE_ENV'] = 'qa-${target}';

    expect(resolveBuildEnv({ buildEnv: 'production-${target}' }, 'ios')).toEqual({
      name: 'qa-${target}',
      source: 'ZE_ENV',
    });
    expect(resolveBuildEnv({}, 'ios')).toEqual({
      name: 'qa-${target}',
      source: 'ZE_ENV',
    });
  });

  it('falls back to the config when ZE_ENV is empty or blank', () => {
    for (const value of ['', '  ']) {
      process.env['ZE_ENV'] = value;
      expect(resolveBuildEnv({ buildEnv: 'production-${target}' }, 'ios')?.source).toBe(
        'zephyr.config'
      );
    }
  });

  it('has no Build Env when neither ZE_ENV nor the config sets one', () => {
    delete process.env['ZE_ENV'];
    expect(resolveBuildEnv({}, 'ios')).toBeUndefined();
  });
});
