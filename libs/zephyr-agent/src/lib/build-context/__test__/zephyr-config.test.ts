import { afterEach, describe, expect, it } from '@rstest/core';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZeErrors, ZephyrError } from '../../errors';
import { defineConfig, getZephyrConfig, mergeRemoteDependencies } from '../zephyr-config';

describe('zephyr config', () => {
  const roots: string[] = [];
  const configEnvKeys = [
    'ZEPHYR_ORG',
    'ZEPHYR_PROJECT',
    'ZEPHYR_APP_NAME',
    'ZEPHYR_REMOTE_DEPENDENCIES',
    'ZEPHYR_ENV_VARS',
    'ZEPHYR_CONFIG_TEST_SECRET',
    'ZEPHYR_CONFIG_TEST_CI',
  ] as const;
  const originalConfigEnv = Object.fromEntries(
    configEnvKeys.map((key) => [key, process.env[key]])
  );

  function createRoot(name = 'case'): string {
    const root = mkdtempSync(join(tmpdir(), `zephyr-config-${name}-`));
    roots.push(root);
    return root;
  }

  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { force: true, recursive: true });
    }
    for (const key of configEnvKeys) {
      const value = originalConfigEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    Reflect.deleteProperty(globalThis, '__ZEPHYR_CONFIG_LOAD_COUNT__');
  });

  it('loads a strict config from a parent of a nested build context', () => {
    const root = createRoot();
    const context = join(root, 'apps', 'web');
    mkdirSync(context, { recursive: true });
    writeFileSync(
      join(root, 'zephyr.config.ts'),
      `export default {
        org: ' configured-org ',
        project: 'configured-project',
        appName: 'configured-app',
        remoteDependencies: {
          remote: ' zephyr:remote.remote-project.remote-org@latest ',
        },
        dependencyUrlMode: 'version',
        runtimeManifest: ' @dev-\${target} ',
        embedRemotes: { exclude: [' analytics ', 'analytics'] },
        buildEnv: ' production-\${target} ',
      } satisfies Record<string, unknown>;`
    );

    const config = getZephyrConfig(context);

    expect(config).toEqual({
      org: 'configured-org',
      project: 'configured-project',
      appName: 'configured-app',
      remoteDependencies: {
        remote: 'zephyr:remote.remote-project.remote-org@latest',
      },
      dependencyUrlMode: 'version',
      runtimeManifest: '@dev-${target}',
      embedRemotes: { exclude: ['analytics'], depth: 1 },
      buildEnv: 'production-${target}',
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.remoteDependencies)).toBe(true);
    expect(Object.isFrozen(config.embedRemotes?.exclude)).toBe(true);
  });

  it('turns embedRemotes on with true and off with false', () => {
    const enabled = createRoot('enabled');
    writeFileSync(
      join(enabled, 'zephyr.config.ts'),
      'export default { embedRemotes: true }'
    );
    expect(getZephyrConfig(enabled)).toEqual({ embedRemotes: { exclude: [], depth: 1 } });

    const disabled = createRoot('disabled');
    writeFileSync(
      join(disabled, 'zephyr.config.ts'),
      'export default { embedRemotes: false }'
    );
    expect(getZephyrConfig(disabled)).toEqual({});
  });

  it('only enables selection for a version-pinned shell with an embedded fallback', () => {
    const config = {
      dependencyUrlMode: 'version',
      embedRemotes: true,
      nativeRuntime: {
        role: 'shell',
        shellRecord: 'native-${target}.json',
        capabilities: ['camera'],
        selection: {
          origin: 'https://mobile.example',
          environmentId: 'ed3a109d-fac5-4e1d-9bf3-f3e5930e1e7b',
          remotes: {
            mobile: {
              applicationUid: 'mobile.project.org',
              manifestUrl: 'https://v1.example/mf-manifest.json',
              manifestDigest: 'a'.repeat(64),
              requirementsDigest: 'b'.repeat(64),
            },
            profile: {
              applicationUid: 'profile.project.org',
              manifestUrl: 'https://v2.example/mf-manifest.json',
              manifestDigest: 'c'.repeat(64),
              requirementsDigest: 'd'.repeat(64),
            },
          },
        },
      },
    };
    const load = (value: unknown) => {
      const root = createRoot();
      writeFileSync(
        join(root, 'zephyr.config.cjs'),
        'module.exports = ' + JSON.stringify(value)
      );
      return getZephyrConfig(root);
    };
    expect(load(config).nativeRuntime).toEqual(config.nativeRuntime);
    const remote = { role: 'remote', capabilities: ['scanner'] };
    expect(load({ nativeRuntime: remote }).nativeRuntime).toEqual(remote);
    const { selection } = config.nativeRuntime;
    for (const invalid of [
      { nativeRuntime: { ...remote, shellRecord: 'native-${target}.json' } },
      ...[
        {},
        { mobile: { ...selection.remotes.mobile, requirementsDigest: '' } },
        { mobile: selection.remotes.mobile, duplicate: selection.remotes.mobile },
      ].map((remotes) => ({
        ...config,
        nativeRuntime: { ...config.nativeRuntime, selection: { ...selection, remotes } },
      })),
      { ...config, dependencyUrlMode: 'selector' },
      { ...config, embedRemotes: false },
      { ...config, runtimeManifest: '@production' },
      { ...config, nativeRuntime: { ...config.nativeRuntime, role: 'remote' } },
      { ...config, nativeRuntime: { ...config.nativeRuntime, shellRecord: 'all.json' } },
      {
        ...config,
        nativeRuntime: {
          ...config.nativeRuntime,
          selection: {
            ...config.nativeRuntime.selection,
            origin: 'https://mobile.example/path',
          },
        },
      },
      {
        ...config,
        nativeRuntime: {
          ...config.nativeRuntime,
          selection: { ...config.nativeRuntime.selection, environmentId: '../other' },
        },
      },
    ])
      expect(() => load(invalid)).toThrow(/nativeRuntime/);
  });

  it('reads the embedRemotes depth', () => {
    const root = createRoot('depth');
    writeFileSync(
      join(root, 'zephyr.config.ts'),
      'export default { embedRemotes: { depth: 3 } }'
    );
    expect(getZephyrConfig(root)).toEqual({ embedRemotes: { exclude: [], depth: 3 } });
  });

  it('supports TypeScript and JavaScript ESM and CommonJS extensions', () => {
    const cases = [
      ['zephyr.config.ts', "export default { appName: 'ts-app' }", 'ts-app'],
      ['zephyr.config.mts', "export default { appName: 'mts-app' }", 'mts-app'],
      ['zephyr.config.cts', "export default { appName: 'cts-app' }", 'cts-app'],
      ['zephyr.config.js', "module.exports = { appName: 'js-app' }", 'js-app'],
      ['zephyr.config.mjs', "export default { appName: 'mjs-app' }", 'mjs-app'],
      ['zephyr.config.cjs', "module.exports = { appName: 'cjs-app' }", 'cjs-app'],
    ] as const;

    for (const [fileName, source, appName] of cases) {
      const root = createRoot(fileName.replaceAll('.', '-'));
      writeFileSync(join(root, fileName), source);
      expect(getZephyrConfig(root).appName).toBe(appName);
    }
  });

  it('returns an immutable empty config when no file is present', () => {
    const config = getZephyrConfig(createRoot());
    expect(config).toEqual({});
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('executes one cached module per fingerprint and reloads after a file change', () => {
    const root = createRoot();
    const configPath = join(root, 'zephyr.config.cjs');
    const source = `
      globalThis.__ZEPHYR_CONFIG_LOAD_COUNT__ =
        (globalThis.__ZEPHYR_CONFIG_LOAD_COUNT__ || 0) + 1;
      module.exports = {
        appName: 'run-' + globalThis.__ZEPHYR_CONFIG_LOAD_COUNT__,
      };
    `;
    writeFileSync(configPath, source);

    const first = getZephyrConfig(root);
    const cached = getZephyrConfig(root);
    expect(first).toBe(cached);
    expect(first.appName).toBe('run-1');

    writeFileSync(configPath, `${source}\n// fingerprint changed`);
    const reloaded = getZephyrConfig(root);
    expect(reloaded).not.toBe(first);
    expect(reloaded.appName).toBe('run-2');
  });

  it('does not read identity or dependency environment overrides', () => {
    const root = createRoot();
    writeFileSync(
      join(root, 'zephyr.config.ts'),
      "export default { org: 'file-org', project: 'file-project' }"
    );
    process.env['ZEPHYR_ORG'] = 'env-org';
    process.env['ZEPHYR_PROJECT'] = 'env-project';
    process.env['ZEPHYR_APP_NAME'] = 'env-app';
    process.env['ZEPHYR_REMOTE_DEPENDENCIES'] = '{"remote":"latest"}';
    delete process.env['ZEPHYR_CONFIG_TEST_SECRET'];
    process.env['ZEPHYR_ENV_VARS'] = '{"ZEPHYR_CONFIG_TEST_SECRET":"value"}';

    expect(getZephyrConfig(root)).toEqual({
      org: 'file-org',
      project: 'file-project',
    });
    expect(process.env['ZEPHYR_CONFIG_TEST_SECRET']).toBeUndefined();
  });

  it('rejects unknown fields, invalid values, and blank values', () => {
    const cases = [
      ["export default { app: 'alias' }", /unknown field: app/],
      ['export default []', /default export must be an object/],
      ['export default { org: 42 }', /org must be a string/],
      ["export default { project: '   ' }", /project must not be empty/],
      [
        'export default { remoteDependencies: { remote: 42 } }',
        /remoteDependencies\.remote must be a string/,
      ],
      [
        "export default { remoteDependencies: { remote: '   ' } }",
        /remoteDependencies\.remote must not be empty/,
      ],
      [
        "export default { dependencyUrlMode: 'tag' }",
        /dependencyUrlMode must be either "selector" or "version"/,
      ],
      ["export default { runtimeManifest: '' }", /runtimeManifest must not be empty/],
      ['export default { runtimeManifest: 42 }', /runtimeManifest must be a string/],
      ["export default { embedRemotes: 'yes' }", /embedRemotes must be true, false, or/],
      [
        "export default { embedRemotes: { exclude: [''] } }",
        /embedRemotes.exclude must be an array of non-empty strings/,
      ],
      [
        'export default { embedRemotes: { only: [] } }',
        /embedRemotes has unknown field: only/,
      ],
      [
        'export default { embedRemotes: { depth: 0 } }',
        /embedRemotes.depth must be a positive integer/,
      ],
      [
        'export default { embedRemotes: { depth: null } }',
        /embedRemotes.depth must be a positive integer/,
      ],
      [
        'export default { embedRemotes: { exclude: null } }',
        /embedRemotes.exclude must be an array of non-empty strings/,
      ],
      [
        "export default { embedRemotes: { depth: '2' } }",
        /embedRemotes.depth must be a positive integer/,
      ],
      ["export default { buildEnv: '  ' }", /buildEnv must not be empty/],
      ['export default { buildEnv: 42 }', /buildEnv must be a string/],
      [
        "export default { buildEnv: 'prod-${platform}' }",
        /buildEnv supports only the \$\{target\} placeholder, found \$\{platform\}/,
      ],
      [
        "export default { buildEnv: '${target}-${env}' }",
        /buildEnv supports only the \$\{target\} placeholder, found \$\{env\}/,
      ],
      [
        "export default { buildEnv: 'prod-${target' }",
        /buildEnv supports only the \$\{target\} placeholder, found \$\{target/,
      ],
      // The Build Env field is `buildEnv`; `environment` was never released.
      ["export default { environment: 'production' }", /unknown field: environment/],
    ] as const;

    for (const [source, expected] of cases) {
      const root = createRoot();
      writeFileSync(join(root, 'zephyr.config.ts'), source);
      expect(() => getZephyrConfig(root)).toThrow(expected);
    }
  });

  it('accepts a Build Env computed in the config, including none', () => {
    const load = (fileName: string, source: string) => {
      const root = createRoot();
      writeFileSync(join(root, fileName), source);
      return getZephyrConfig(root);
    };
    const ciOnly =
      "export default { buildEnv: process.env['ZEPHYR_CONFIG_TEST_CI'] ? 'production-${target}' : undefined }";

    expect(
      load('zephyr.config.cjs', "module.exports = { buildEnv: 'a-${target}-${target}' }")
    ).toEqual({ buildEnv: 'a-${target}-${target}' });
    expect(load('zephyr.config.cjs', 'module.exports = { buildEnv: undefined }')).toEqual(
      {}
    );
    delete process.env['ZEPHYR_CONFIG_TEST_CI'];
    expect(load('zephyr.config.ts', ciOnly)).toEqual({});
    process.env['ZEPHYR_CONFIG_TEST_CI'] = 'true';
    expect(load('zephyr.config.ts', ciOnly)).toEqual({
      buildEnv: 'production-${target}',
    });
  });

  it('rejects ambiguous config files in the same directory', () => {
    const root = createRoot();
    writeFileSync(join(root, 'zephyr.config.ts'), 'export default {}');
    writeFileSync(join(root, 'zephyr.config.mjs'), 'export default {}');

    expect(() => getZephyrConfig(root)).toThrow(/multiple config files found/);
  });

  it('wraps config failures with a bounded, redacted message', () => {
    const root = createRoot();
    const secret = 'do-not-leak-this-token';
    writeFileSync(
      join(root, 'zephyr.config.ts'),
      `throw new Error(${JSON.stringify(`config exploded ${'x'.repeat(5_000)} token=${secret}`)})`
    );

    try {
      getZephyrConfig(root);
      throw new Error('expected config loading to fail');
    } catch (error: unknown) {
      expect(ZephyrError.is(error, ZeErrors.ERR_ZEPHYR_CONFIG_NOT_VALID)).toBe(true);
      expect((error as Error).message).toContain('config exploded');
      expect((error as Error).message).toContain('[truncated]');
      expect((error as Error).message).not.toContain(secret);
      expect((error as Error).message.length).toBeLessThan(1_300);
    }
  });

  it('merges config remotes over package remotes without mutation', () => {
    const packageDependencies = { shared: '1.0.0', packageOnly: '2.0.0' };
    const config = Object.freeze({
      remoteDependencies: Object.freeze({ shared: 'latest', configOnly: 'next' }),
    });

    expect(mergeRemoteDependencies(packageDependencies, config)).toEqual({
      shared: 'latest',
      packageOnly: '2.0.0',
      configOnly: 'next',
    });
    expect(packageDependencies).toEqual({ shared: '1.0.0', packageOnly: '2.0.0' });
  });

  it('defineConfig preserves the user object for contextual typing', () => {
    const config = { org: 'org', project: 'project' };
    expect(defineConfig(config)).toBe(config);
  });
});
