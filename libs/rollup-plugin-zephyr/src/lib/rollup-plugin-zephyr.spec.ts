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
//   Scenario: existing targets keep working
//     Given a caller passes target "web", "ios" or "android"
//     Then the target guard does not throw
//
// The remaining scenarios in this file cover the plugin lifecycle and are described by the test names.
import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type * as ZephyrAgent from 'zephyr-agent';
import type { Mock } from '@rstest/core';
import { handleGlobalError, zeBuildDashData } from 'zephyr-agent';
import { withZephyr } from './rollup-plugin-zephyr';

const mocks = rs.hoisted(() => {
  const engine = {
    build_id: Promise.resolve('build-id'),
    start_new_build: rs.fn(),
    upload_assets: rs.fn(),
    build_finished: rs.fn(),
    build_failed: rs.fn(),
  };
  return {
    engine,
    deferCreate: rs.fn(),
    getAssetsMap: rs.fn().mockReturnValue({}),
  };
});

rs.mock('zephyr-agent', () => ({
  assertZephyrBundlerBuildTarget: (rs.requireActual('zephyr-agent') as typeof ZephyrAgent)
    .assertZephyrBundlerBuildTarget,
  isZephyrDisabled: () => false,
  ZephyrEngine: {
    defer_create: () => ({
      zephyr_engine_defer: Promise.resolve(mocks.engine),
      zephyr_defer_create: mocks.deferCreate,
    }),
  },
  zeBuildDashData: rs.fn().mockResolvedValue({}),
  handleGlobalError: rs.fn(),
}));

rs.mock('./transform/get-assets-map', () => ({
  getAssetsMap: mocks.getAssetsMap,
}));

function federationMetadata() {
  const mfConfigs = [
    { name: 'shell', filename: 'shell/remoteEntry.js' },
    { name: 'checkout', filename: 'checkout/remoteEntry.js' },
  ];
  const federation = [
    {
      name: 'shell',
      remote: 'shell/remoteEntry.js',
      library_type: 'var',
    },
    {
      name: 'checkout',
      remote: 'checkout/remoteEntry.js',
      library_type: 'var',
    },
  ];
  return { mfConfigs, federation };
}

describe('rollup Zephyr lifecycle', () => {
  beforeEach(() => {
    rs.clearAllMocks();
    mocks.engine.start_new_build.mockResolvedValue(undefined);
    mocks.engine.upload_assets.mockResolvedValue(undefined);
    mocks.engine.build_finished.mockResolvedValue(undefined);
    (zeBuildDashData as Mock).mockResolvedValue({});
  });

  it('rolls back a failed upload and permits the next writeBundle retry', async () => {
    const uploadFailure = new Error('upload failed');
    mocks.engine.upload_assets.mockRejectedValueOnce(uploadFailure);
    const plugin = withZephyr();
    await plugin.buildStart({ input: 'src/index.ts' } as never);

    await plugin.writeBundle({} as never, {});
    await plugin.writeBundle({} as never, {});

    expect(handleGlobalError).toHaveBeenCalledWith(uploadFailure);
    expect(mocks.engine.build_failed).toHaveBeenCalledTimes(1);
    expect(mocks.engine.build_failed).toHaveBeenCalledWith(uploadFailure);
    expect(mocks.engine.start_new_build).toHaveBeenCalledTimes(2);
    expect(mocks.engine.build_finished).toHaveBeenCalledTimes(1);
  });

  it('releases the active generation when Rollup reports a build error', async () => {
    const plugin = withZephyr();
    await plugin.buildStart({ input: 'src/index.ts' } as never);
    const compileFailure = new Error('compile failed');
    await plugin.buildEnd(compileFailure);

    // The engine reports build:failed with this error (see zephyr-agent).
    expect(mocks.engine.build_failed).toHaveBeenCalledTimes(1);
    expect(mocks.engine.build_failed).toHaveBeenCalledWith(compileFailure);
  });

  it('passes the selected target into the engine before Rollup starts a build', async () => {
    const plugin = withZephyr({ target: 'android' });

    await plugin.buildStart({ input: 'src/index.ts' } as never);

    expect(mocks.deferCreate).toHaveBeenCalledWith({
      builder: 'rollup',
      context: 'src/index.ts',
      target: 'android',
    });
  });

  it('rejects unsupported targets before creating a Rollup plugin', () => {
    expect(() => withZephyr({ target: 'desktop' as never })).toThrow(
      'withZephyr({ target }) must be one of'
    );
  });

  it('rejects the worker target and points to ze-cli', () => {
    // @ts-expect-error worker is publishable through ze-cli only
    const run = () => withZephyr({ target: 'worker' });

    expect(run).toThrow(TypeError);
    expect(run).toThrow('withZephyr({ target }) does not support "worker"');
    expect(run).toThrow('ze-cli');
  });

  it('rejects the retired tap-app target before creating a Rollup plugin', () => {
    expect(() => withZephyr({ target: 'tap-app' as never })).toThrow(
      'withZephyr({ target }) must be one of web, ios, android; received "tap-app".'
    );
  });

  it('keeps accepting the web, ios and android targets', () => {
    for (const target of ['web', 'ios', 'android'] as const) {
      expect(() => withZephyr({ target })).not.toThrow();
    }
  });

  it('publishes every federation container without selecting a legacy first entry', async () => {
    const { mfConfigs, federation } = federationMetadata();
    (zeBuildDashData as Mock).mockResolvedValue({
      remote: 'stale-legacy-entry.js',
      mf_manifest: 'stale-manifest.json',
      library_type: 'var',
      exposes: { './stale': './stale.ts' },
      shared: { stale: {} },
    });
    const plugin = withZephyr({ target: 'web', mfConfigs, federation });

    await plugin.buildStart({ input: 'src/index.ts' } as never);
    await plugin.writeBundle({} as never, {});

    const upload = mocks.engine.upload_assets.mock.calls[0]?.[0];
    expect(upload).toEqual(
      expect.objectContaining({
        mfConfigs,
        buildStats: expect.objectContaining({
          federation,
          remote: undefined,
          mf_manifest: undefined,
          library_type: undefined,
          exposes: undefined,
          shared: undefined,
        }),
      })
    );
    expect(upload).not.toHaveProperty('mfConfig');
  });

  it('derives legacy mfConfig only for one complete container', async () => {
    const mfConfig = {
      name: 'shell',
      filename: 'shell/remoteEntry.js',
    };
    const federation = [
      {
        name: 'shell',
        remote: 'shell/remoteEntry.js',
        library_type: 'var',
      },
    ];
    const plugin = withZephyr({
      target: 'web',
      mfConfigs: [mfConfig],
      federation,
    });

    await plugin.buildStart({ input: 'src/index.ts' } as never);
    await plugin.writeBundle({} as never, {});

    const upload = mocks.engine.upload_assets.mock.calls[0]?.[0];
    expect(upload).toEqual(
      expect.objectContaining({
        mfConfig,
        mfConfigs: [mfConfig],
        buildStats: expect.objectContaining({
          federation,
          remote: 'shell/remoteEntry.js',
          library_type: 'var',
        }),
      })
    );
  });
});
