import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from '@rstest/core';
import type { ZephyrEngine } from 'zephyr-agent';
import { createMinimalBuildStats, resolveCatalogDependencies } from './metro-build-stats';

const originalZeEnv = process.env['ZE_ENV'];

afterEach(() => {
  if (originalZeEnv === undefined) {
    delete process.env['ZE_ENV'];
  } else {
    process.env['ZE_ENV'] = originalZeEnv;
  }
});

function createMockEngine(envOverrides: Partial<ZephyrEngine['env']> = {}): ZephyrEngine {
  return {
    application_uid: 'cal2-mobile.with-tap2.zephyrcloudio',
    applicationProperties: {
      org: 'zephyrcloudio',
      project: 'with-tap2',
      name: 'cal2-mobile',
      version: '0.1.0',
    },
    gitProperties: {
      git: {
        name: 'CI Bot',
        email: 'ci@example.com',
        branch: 'main',
        commit: 'abc1234',
        tags: [],
      },
    },
    env: {
      isCI: true,
      target: 'ios',
      ssr: false,
      ...envOverrides,
    },
    snapshotId: Promise.resolve('ci-42.cal2-mobile.with-tap2.zephyrcloudio'),
    build_id: Promise.resolve('42'),
    application_configuration: Promise.resolve({
      EDGE_URL: 'https://ze.zephyrcloud.app/',
      PLATFORM: 'cloudflare',
      DELIMITER: '-',
      username: 'ci-user',
    }),
  } as unknown as ZephyrEngine;
}

describe('createMinimalBuildStats', () => {
  it('forwards environment, target, and username from zephyr_engine', async () => {
    delete process.env['ZE_ENV'];

    const stats = await createMinimalBuildStats(
      createMockEngine({ env: 'production-ios', target: 'ios', isCI: true })
    );

    expect(stats.environment).toBe('production-ios');
    expect(stats.context).toEqual({
      isCI: true,
      username: 'ci-user',
      env: 'production-ios',
      target: 'ios',
    });
  });

  it('falls back to process.env.ZE_ENV when zephyr_engine.env.env is unset', async () => {
    process.env['ZE_ENV'] = 'dev-ios';

    const stats = await createMinimalBuildStats(
      createMockEngine({ env: undefined, target: 'ios', isCI: false })
    );

    expect(stats.environment).toBe('dev-ios');
    expect(stats.context).toEqual({
      isCI: false,
      username: 'ci-user',
      env: 'dev-ios',
      target: 'ios',
    });
  });

  it('defaults environment to an empty string when no environment is set', async () => {
    delete process.env['ZE_ENV'];

    const stats = await createMinimalBuildStats(
      createMockEngine({ env: undefined, target: 'android', isCI: false })
    );

    expect(stats.environment).toBe('');
    expect(stats.context).toEqual({
      isCI: false,
      username: 'ci-user',
      env: undefined,
      target: 'android',
    });
  });
});

describe('resolveCatalogDependencies', () => {
  it('resolves default and named catalogs from the nearest workspace', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'zephyr-catalogs-'));
    const application = join(workspace, 'examples', 'application');

    mkdirSync(application, { recursive: true });
    writeFileSync(
      join(workspace, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  react: ^19.2.7',
        'catalogs:',
        '  tooling:',
        '    typescript: ~5.9.3',
      ].join('\n')
    );

    expect(
      resolveCatalogDependencies(
        {
          react: 'catalog:',
          typescript: 'catalog:tooling',
          vite: '^8.1.4',
        },
        application
      )
    ).toEqual({
      react: '^19.2.7',
      typescript: '~5.9.3',
      vite: '^8.1.4',
    });
  });

  it('preserves unresolved catalog references instead of inventing a version', () => {
    const directory = mkdtempSync(join(tmpdir(), 'zephyr-no-catalogs-'));

    expect(
      resolveCatalogDependencies(
        {
          react: 'catalog:',
          typescript: 'catalog:tooling',
        },
        directory
      )
    ).toEqual({
      react: 'catalog:',
      typescript: 'catalog:tooling',
    });
  });
});
