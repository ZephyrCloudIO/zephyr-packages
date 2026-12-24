// BDD description (unit tests are generated from this description):
//
//   Scenario: the plugin guards its public `target` option
//     Given an untyped caller passes an unsupported target such as "desktop"
//     Then the plugin throws before doing any work
//
//   Scenario: the plugin rejects the worker target
//     Given a caller passes target "worker"
//     Then the plugin throws a TypeError that points to ze-cli
//     And the "worker" literal is a compile-time error for typed callers
//
//   Scenario: the plugin rejects the retired tap-app target
//     Given an untyped caller passes target "tap-app"
//     Then the plugin throws before doing any work
//
//   Scenario: supported targets keep working
//     Given a caller passes target "web", "ios" or "android"
//     Then the target guard does not throw
//
// The remaining scenarios in this file cover the plugin lifecycle and are described by the test names.
import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';
import type * as ZephyrAgent from 'zephyr-agent';
import type { ZeResolvedDependency } from 'zephyr-agent';
import {
  snapshotPlugins,
  restorePlugins,
} from '../../../zephyr-xpack-internal/src/xpack-extract/plugin-snapshot';
import type { Configuration } from './with-zephyr';

const mocks = rs.hoisted(() => {
  const engine = {
    env: { target: 'web' },
    npmProperties: {} as { zephyrDependencies?: Record<string, unknown> },
    federated_dependencies: null as ZeResolvedDependency[] | null,
    resolve_remote_dependencies: rs.fn(),
    build_id: Promise.resolve('build-1'),
    hasActiveBuild: true,
    build_failed: rs.fn(),
  };
  return {
    engine,
    create: rs.fn(async () => engine),
    getGlobal: rs.fn(() => ({})),
    handleGlobalError: rs.fn((error: unknown, options?: { failBuild?: boolean }) => {
      if (options?.failBuild ?? process.env['ZE_FAIL_BUILD'] === 'true') throw error;
    }),
    snapshotPlugins: rs.fn(() => ['snapshot']),
    restorePlugins: rs.fn(),
    isZephyrDisabled: rs.fn(() => false),
    disableZephyrForXpack: rs.fn((config: unknown) => config),
    extractFederatedDependencyPairs: rs.fn(),
    extractLibraryType: rs.fn(() => 'module'),
    mutWebpackFederatedRemotesConfig: rs.fn(),
    makeCopyOfModuleFederationOptions: rs.fn(),
    coordinateXPackCompilers: rs.fn(),
  };
});

rs.mock('zephyr-agent', () => ({
  assertZephyrBundlerBuildTarget: (rs.requireActual('zephyr-agent') as typeof ZephyrAgent)
    .assertZephyrBundlerBuildTarget,
  getGlobal: mocks.getGlobal,
  isZephyrDisabled: mocks.isZephyrDisabled,
  handleGlobalError: mocks.handleGlobalError,
  ZephyrEngine: { create: mocks.create },
}));

rs.mock('zephyr-xpack-internal', () => ({
  ...(rs.requireActual(
    '../../../zephyr-xpack-internal/src/xpack-extract/keep-local-dev-remotes'
  ) as object),
  disableZephyrForXpack: mocks.disableZephyrForXpack,
  extractFederatedDependencyPairs: mocks.extractFederatedDependencyPairs,
  extractLibraryType: mocks.extractLibraryType,
  mutWebpackFederatedRemotesConfig: mocks.mutWebpackFederatedRemotesConfig,
  makeCopyOfModuleFederationOptions: mocks.makeCopyOfModuleFederationOptions,
  coordinateXPackCompilers: mocks.coordinateXPackCompilers,
  snapshotPlugins: mocks.snapshotPlugins,
  restorePlugins: mocks.restorePlugins,
}));

rs.mock('./ze-rspack-plugin', () => ({
  ZeRspackPlugin: class ZeRspackPlugin {
    constructor(readonly options: unknown) {}
  },
}));

import { withZephyr } from './with-zephyr';

function dependency(name: string): ZeResolvedDependency {
  return {
    name,
    version: '1.0.0',
    application_uid: `org.project.${name}`,
    default_url: `https://example.test/${name}`,
    remote_entry_url: `https://example.test/${name}/remoteEntry.js`,
    library_type: 'module',
  };
}

describe('Rspack withZephyr compiler arrays', () => {
  beforeEach(() => {
    rs.clearAllMocks();
    mocks.engine.env.target = 'web';
    mocks.engine.federated_dependencies = null;
    mocks.extractFederatedDependencyPairs.mockImplementation((config) => {
      if (config.name === 'broken') throw new Error('invalid federation config');
      return [{ name: config.name }];
    });
    mocks.engine.resolve_remote_dependencies.mockImplementation(async (pairs) => {
      const resolved = [dependency(pairs[0].name)];
      // Match ZephyrEngine's stateful API: each call replaces this field.
      mocks.engine.federated_dependencies = resolved;
      return resolved;
    });
    mocks.coordinateXPackCompilers.mockImplementation((_engine, configs) => ({
      coordinator: { coordinated: true },
      compilers: configs.map((config: { name?: string }, index: number) => ({
        participant: config.name ?? `compiler-${index}`,
        assetPrefix: config.name,
      })),
    }));
  });

  it('restores actual nested federation state after partial array configuration', async () => {
    const remotes = { remote: 'remote@http://localhost:3001/remoteEntry.js' };
    const runtimePlugins = ['user-runtime'];
    const federation = {
      name: 'ModuleFederationPlugin',
      apply() {},
      _options: { name: 'host', remotes, runtimePlugins },
    };
    const configs = [{ name: 'client', plugins: [federation] }, { name: 'broken' }];
    mocks.snapshotPlugins.mockImplementationOnce(snapshotPlugins as never);
    mocks.restorePlugins.mockImplementationOnce(restorePlugins);
    mocks.mutWebpackFederatedRemotesConfig.mockImplementationOnce(() => {
      remotes.remote = 'remote@https://example.test/remoteEntry.js';
      runtimePlugins.push('zephyr-runtime');
    });

    await expect(withZephyr({ failBuild: false })(configs as never)).resolves.toBe(
      configs
    );

    expect(configs[0]?.plugins).toEqual([federation]);
    expect(remotes.remote).toBe('remote@http://localhost:3001/remoteEntry.js');
    expect(runtimePlugins).toEqual(['user-runtime']);
  });

  it.each([false, true])(
    'handles snapshot errors with failBuild=%s',
    async (failBuild) => {
      const error = new Error('snapshot failed');
      mocks.snapshotPlugins.mockImplementationOnce(() => {
        throw error;
      });
      const configs = [{ name: 'client' }, { name: 'server' }];
      const result = withZephyr({ failBuild })(configs as never);
      if (failBuild) await expect(result).rejects.toBe(error);
      else await expect(result).resolves.toBe(configs);
      expect(mocks.create).not.toHaveBeenCalled();
    }
  );

  it('initializes missing plugin arrays and preserves remotes from every compiler', async () => {
    const configs = [
      { name: 'client', context: '/repo', output: { path: '/repo/dist/client' } },
      { name: 'server', context: '/repo', output: { path: '/repo/dist/server' } },
    ] as unknown as Configuration[];

    mocks.engine.resolve_remote_dependencies.mockImplementation(async (pairs) => {
      expect(mocks.engine.env.target).toBe('ios');
      const resolved = [dependency(pairs[0].name)];
      mocks.engine.federated_dependencies = resolved;
      return resolved;
    });

    const result = await withZephyr({ target: 'ios' })(configs);

    expect(result).toBe(configs);
    expect(configs[0]?.plugins).toHaveLength(1);
    expect(configs[1]?.plugins).toHaveLength(1);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.engine.env.target).toBe('ios');
    expect(mocks.engine.federated_dependencies?.map(({ name }) => name)).toEqual([
      'client',
      'server',
    ]);
  });

  it('rejects unsupported targets before creating an engine', () => {
    expect(() => withZephyr({ target: 'desktop' as never })).toThrow(
      'withZephyr({ target }) must be one of'
    );
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('rejects the worker target and points to ze-cli', () => {
    // @ts-expect-error worker is publishable through ze-cli only
    const run = () => withZephyr({ target: 'worker' });

    expect(run).toThrow(TypeError);
    expect(run).toThrow('withZephyr({ target }) does not support "worker"');
    expect(run).toThrow('ze-cli');
  });

  it('rejects the retired tap-app target before creating an engine', () => {
    expect(() => withZephyr({ target: 'tap-app' as never })).toThrow(
      'withZephyr({ target }) must be one of web, ios, android; received "tap-app".'
    );
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('keeps accepting the web, ios and android targets', () => {
    expect(() => withZephyr({ target: 'web' })).not.toThrow();
    expect(() => withZephyr({ target: 'ios' })).not.toThrow();
    expect(() => withZephyr({ target: 'android' })).not.toThrow();
  });

  describe('when Zephyr fails while configuring a compiler array', () => {
    const originalFailBuild = process.env['ZE_FAIL_BUILD'];

    function brokenArray(): Configuration[] {
      return [
        { name: 'client', context: '/repo' },
        { name: 'broken', context: '/repo' },
      ] as unknown as Configuration[];
    }

    afterEach(() => {
      if (originalFailBuild === undefined) delete process.env['ZE_FAIL_BUILD'];
      else process.env['ZE_FAIL_BUILD'] = originalFailBuild;
    });

    it('lets the failBuild option override ZE_FAIL_BUILD in both directions', async () => {
      delete process.env['ZE_FAIL_BUILD'];
      await expect(withZephyr({ failBuild: true })(brokenArray())).rejects.toThrow(
        'invalid federation config'
      );

      process.env['ZE_FAIL_BUILD'] = 'true';
      const configs = brokenArray();
      await expect(withZephyr({ failBuild: false })(configs)).resolves.toBe(configs);
    });

    it('fails the build when ZE_FAIL_BUILD=true', async () => {
      process.env['ZE_FAIL_BUILD'] = 'true';

      await expect(withZephyr()(brokenArray())).rejects.toThrow(
        'invalid federation config'
      );
      expect(mocks.handleGlobalError).toHaveBeenCalledTimes(1);
      expect(mocks.engine.build_failed).toHaveBeenCalledTimes(1);
    });

    it('keeps the build green without ZE_FAIL_BUILD and removes the partial plugins', async () => {
      delete process.env['ZE_FAIL_BUILD'];
      const configs = brokenArray();

      await expect(withZephyr()(configs)).resolves.toBe(configs);

      expect(mocks.handleGlobalError).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'invalid federation config' }),
        { failBuild: undefined }
      );
      expect(mocks.restorePlugins).toHaveBeenCalledWith(configs, ['snapshot']);
      expect(mocks.engine.build_failed).toHaveBeenCalledTimes(1);
    });

    it('fails the build when Zephyr cannot start and ZE_FAIL_BUILD=true', async () => {
      process.env['ZE_FAIL_BUILD'] = 'true';
      const unreachable = new Error('Zephyr cannot be reached');
      mocks.create.mockRejectedValueOnce(unreachable);

      await expect(withZephyr()(brokenArray())).rejects.toBe(unreachable);
      expect(mocks.engine.build_failed).not.toHaveBeenCalled();
    });

    it('keeps the build green when Zephyr cannot start and ZE_FAIL_BUILD is unset', async () => {
      delete process.env['ZE_FAIL_BUILD'];
      const unreachable = new Error('Zephyr cannot be reached');
      mocks.create.mockRejectedValueOnce(unreachable);
      const configs = brokenArray();

      await expect(withZephyr()(configs)).resolves.toBe(configs);

      expect(mocks.handleGlobalError).toHaveBeenCalledWith(unreachable, {
        failBuild: undefined,
      });
      expect(mocks.restorePlugins).toHaveBeenCalledWith(configs, ['snapshot']);
    });
  });

  it('releases the direct build before logging configuration errors', async () => {
    const config = { name: 'broken', context: '/repo' } as unknown as Configuration;

    await expect(withZephyr({ failBuild: false })(config)).resolves.toBe(config);

    expect(mocks.engine.build_failed).toHaveBeenCalledTimes(1);
    expect(mocks.handleGlobalError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'invalid federation config' }),
      { failBuild: false }
    );
  });
  it('skips every Zephyr step when ZE_DISABLED is set', async () => {
    mocks.isZephyrDisabled.mockReturnValue(true);
    const configs = [
      { name: 'client', context: '/repo' },
      { name: 'server', context: '/repo' },
    ] as unknown as Configuration[];

    try {
      await expect(withZephyr()(configs)).resolves.toBe(configs);
      await expect(withZephyr()(configs[0] as Configuration)).resolves.toBe(configs[0]);
    } finally {
      mocks.isZephyrDisabled.mockReturnValue(false);
    }

    expect(mocks.disableZephyrForXpack).toHaveBeenCalledTimes(2);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.extractFederatedDependencyPairs).not.toHaveBeenCalled();
    expect(mocks.coordinateXPackCompilers).not.toHaveBeenCalled();
  });

  it('forwards failBuild to the upload plugin', async () => {
    const config = { name: 'client', context: '/repo' } as unknown as Configuration;

    await withZephyr({ failBuild: true })(config);

    const [plugin] = config.plugins as unknown as { options: { failBuild?: boolean } }[];
    expect(plugin?.options.failBuild).toBe(true);
  });

  it('leaves local remotes to the dev server unless zephyr:dependencies declares them', async () => {
    const local = { name: 'catalog', version: 'catalog@http://localhost:3001/entry.js' };
    const declared = { name: 'cart', version: 'cart@http://localhost:3002/entry.js' };
    mocks.extractFederatedDependencyPairs.mockReturnValue([local, declared]);
    mocks.engine.npmProperties = { zephyrDependencies: { cart: { version: 'latest' } } };
    process.env['RSPACK_SERVE'] = 'true';

    try {
      await withZephyr()({ name: 'host', context: '/repo' } as unknown as Configuration);
    } finally {
      delete process.env['RSPACK_SERVE'];
      mocks.engine.npmProperties = {};
    }

    expect(mocks.engine.resolve_remote_dependencies.mock.calls[0]?.[0]).toEqual([
      declared,
    ]);
  });

  it('rejects direct configuration errors when failBuild is set', async () => {
    const config = { name: 'broken', context: '/repo' } as unknown as Configuration;
    mocks.handleGlobalError.mockImplementationOnce(
      (error: unknown, options?: { failBuild?: boolean }) => {
        if (options?.failBuild) throw error;
      }
    );

    await expect(withZephyr({ failBuild: true })(config)).rejects.toThrow(
      'invalid federation config'
    );
    expect(mocks.engine.build_failed).toHaveBeenCalledTimes(1);
  });
});
