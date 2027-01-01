import { getZephyrConfig } from 'zephyr-agent' with { rstest: 'importActual' };
import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';

/**
 * The real withZephyr under the real zephyrCommandWrapper. Only the Zephyr engine, the
 * publication plugin and Module Federation's config loading are replaced.
 */

const { resolvedTargets, pluginPlatforms } = rs.hoisted(() => ({
  /** Engine target at the moment withZephyr resolved remotes, per engine. */
  resolvedTargets: [] as string[],
  pluginPlatforms: [] as string[],
}));

rs.mock('zephyr-agent', () => {
  const createMockEngine = () => {
    const engine = {
      application_uid: 'app.project.org',
      env: { target: 'web' as string },
      hasActiveBuild: false,
      build_failed: rs.fn(),
      resolve_remote_dependencies: rs.fn(async () => {
        resolvedTargets.push(engine.env.target);
        return [];
      }),
    };
    return engine;
  };
  return {
    getZephyrConfig,
    isZephyrDisabled: () => false,
    logZephyrDisabled: rs.fn(),
    ze_log: { config: rs.fn(), app: rs.fn(), error: rs.fn(), manifest: rs.fn() },
    logFn: rs.fn(),
    ZephyrEngine: { create: rs.fn(async () => createMockEngine()) },
    ZephyrError: Object.assign(
      rs.fn().mockImplementation((code: string, options?: { message?: string }) => {
        const error = new Error(options?.message ?? code);
        return error;
      }),
      { is: () => false }
    ),
    ZeErrors: {
      ERR_UNKNOWN: 'ERR_UNKNOWN',
      ERR_INVALID_MF_CONFIG: 'ERR_INVALID_MF_CONFIG',
    },
    collectZEPublicVars: () => ({}),
    createManifestContent: () => '{}',
    handleGlobalError: (error: unknown) => {
      throw error;
    },
  };
});

rs.mock('../zephyr-metro-plugin', () => ({
  ZephyrMetroPlugin: rs.fn().mockImplementation((options: { platform: string }) => {
    pluginPlatforms.push(options.platform);
    return {
      beforeBuild: rs.fn().mockResolvedValue(undefined),
      afterBuild: rs.fn().mockResolvedValue(undefined),
      applyToFederationConfig: rs.fn(),
      zephyr_engine: { build_failed: rs.fn() },
    };
  }),
}));

rs.mock('fs', () => ({
  existsSync: () => true,
  mkdirSync: rs.fn(),
  readFileSync: () => '// transformer',
  writeFileSync: rs.fn(),
  renameSync: rs.fn(),
  promises: { writeFile: rs.fn().mockResolvedValue(undefined) },
}));

rs.mock('module', () => ({
  createRequire: () =>
    Object.assign(() => ({ version: '0.0.0-test' }), {
      resolve: (id: string) => `/project/node_modules/${id}/index.js`,
    }),
}));

import { ZephyrEngine, logFn } from 'zephyr-agent';
import type { ConfigT } from 'metro-config';
import { withZephyr, type ZephyrMetroOptions } from '../with-zephyr';
import { zephyrCommandWrapper } from '../zephyr-metro-command-wrapper';

const baseConfig = { projectRoot: '/project', transformer: {}, resolver: {}, server: {} };

/** What `withModuleFederation` does at the end of every config evaluation. */
function federate(config: ConfigT): ConfigT {
  global.__METRO_FEDERATION_CONFIG = { name: 'App', remotes: {} };
  return config;
}

/** Metro.config.js exporting a function: Metro calls it on every load. */
function functionExport(options: ZephyrMetroOptions) {
  return async () =>
    federate(await withZephyr(options)(baseConfig as unknown as ConfigT));
}

/** Metro.config.js exporting a promise: Node evaluates it once and caches it. */
function promiseExport(options: ZephyrMetroOptions) {
  let cached: Promise<ConfigT> | undefined;
  return () =>
    (cached ??= withZephyr(options)(baseConfig as unknown as ConfigT).then(federate));
}

async function runCommand(load: () => Promise<unknown>, platform: 'ios' | 'android') {
  const bundle = await zephyrCommandWrapper(
    // MF's bundle commands load the Metro config again before bundling.
    async () => {
      await load();
      return 'bundled';
    },
    async () => load(),
    () => undefined
  );
  return bundle([{ platform, dev: false }], { root: '/project' }, {});
}

describe('withZephyr under zephyrCommandWrapper', () => {
  beforeEach(() => {
    rs.clearAllMocks();
    resolvedTargets.length = 0;
    pluginPlatforms.length = 0;
  });

  afterEach(() => {
    delete global.__METRO_FEDERATION_CONFIG;
    delete global.__ZEPHYR_METRO_BUNDLE_COMMAND__;
    delete global.__ZEPHYR_METRO_CONFIGURED_TARGET__;
    delete global.__ZEPHYR_METRO_RUNTIME_MANIFEST__;
    delete global.__ZEPHYR_METRO_ENV_REWRITE__;
  });

  it("configures a function-exported config for --platform on both of the command's loads", async () => {
    await expect(runCommand(functionExport({ name: 'App' }), 'android')).resolves.toBe(
      'bundled'
    );

    expect(resolvedTargets).toEqual(['android', 'android']);
    expect(pluginPlatforms).toEqual(['android']);
    expect(global.__ZEPHYR_METRO_BUNDLE_COMMAND__).toBeUndefined();
  });

  it('configures a promise-exported config first loaded by the command', async () => {
    await runCommand(promiseExport({ name: 'App' }), 'ios');

    expect(resolvedTargets).toEqual(['ios']);
    expect(pluginPlatforms).toEqual(['ios']);
  });

  it('lets --platform win over a differing target and warns once', async () => {
    await runCommand(functionExport({ name: 'App', target: 'ios' }), 'android');

    expect(resolvedTargets).toEqual(['android', 'android']);
    expect(rs.mocked(logFn).mock.calls).toEqual([
      ['warn', expect.stringContaining('configuring Metro for "android"')],
    ]);
  });

  it('rejects a promise-exported config evaluated before the command', async () => {
    const load = promiseExport({ name: 'App' });
    await load();

    await expect(runCommand(load, 'ios')).rejects.toThrow(
      'ran before this Zephyr bundle command started'
    );
    expect(ZephyrEngine.create).not.toHaveBeenCalled();
    expect(pluginPlatforms).toEqual([]);
  });

  it('rejects a promise-exported config a command for the other platform evaluated', async () => {
    const load = promiseExport({ name: 'App' });
    await runCommand(load, 'android');

    await expect(runCommand(load, 'ios')).rejects.toThrow(
      'configured Metro for "android"'
    );
    expect(pluginPlatforms).toEqual(['android']);
  });
});
