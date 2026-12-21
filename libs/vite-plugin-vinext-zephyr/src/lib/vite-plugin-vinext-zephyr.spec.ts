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
import * as path from 'node:path';

const mocks = rs.hoisted(() => ({
  deferCreate: rs.fn(),
  zephyrDeferCreate: rs.fn(),
  buildAssetsMap: rs.fn(),
  collectOutputDirectoryAssets: rs.fn(),
  detectEntrypointFromAssets: rs.fn(),
  injectRscAssetsManifest: rs.fn(),
  resolveVinextEntrypoint: rs.fn(),
  resolveVinextOutputMounts: rs.fn(),
  completeParticipant: rs.fn(),
  contribute: rs.fn(),
  completePostprocess: rs.fn(),
  publish: rs.fn(),
  uploadAssets: rs.fn(),
  zeBuildDashData: rs.fn(),
  applicationContextOptions: undefined as
    | {
        publish: (publication: {
          assetsMap: Record<string, unknown>;
        }) => Promise<unknown>;
      }
    | undefined,
  beginBuildOptions: undefined as Record<string, unknown> | undefined,
}));

rs.mock('zephyr-agent', () => {
  class MockZephyrError extends Error {
    constructor(_code: unknown, options?: { message?: string }) {
      super(options?.message ?? String(_code));
    }
  }

  return {
    ApplicationContext: class {
      constructor(options: {
        publish: (publication: {
          assetsMap: Record<string, unknown>;
        }) => Promise<unknown>;
      }) {
        mocks.applicationContextOptions = options;
      }

      beginBuild(options: Record<string, unknown>) {
        mocks.beginBuildOptions = options;
        return {
          completeParticipant: mocks.completeParticipant,
          contribute: mocks.contribute,
          completePostprocess: mocks.completePostprocess,
          publish: mocks.publish,
        };
      }
    },
    assertZephyrBundlerBuildTarget: (
      rs.requireActual('zephyr-agent') as typeof ZephyrAgent
    ).assertZephyrBundlerBuildTarget,
    buildAssetsMap: mocks.buildAssetsMap,
    handleGlobalError: rs.fn(),
    zeBuildDashData: mocks.zeBuildDashData,
    ZeErrors: { ERR_DEPLOY_LOCAL_BUILD: 'ERR_DEPLOY_LOCAL_BUILD' },
    isZephyrDisabled: () => false,
    ZephyrEngine: { defer_create: mocks.deferCreate },
    ZephyrError: MockZephyrError,
    ze_log: { upload: rs.fn() },
  };
});

rs.mock('./internal/vinext-output', () => ({
  collectOutputDirectoryAssets: mocks.collectOutputDirectoryAssets,
  detectEntrypointFromAssets: mocks.detectEntrypointFromAssets,
  injectRscAssetsManifest: mocks.injectRscAssetsManifest,
  resolveVinextEntrypoint: mocks.resolveVinextEntrypoint,
  resolveVinextOutputMounts: mocks.resolveVinextOutputMounts,
}));

import { withZephyrVinext } from './vite-plugin-vinext-zephyr';

describe('withZephyrVinext', () => {
  beforeEach(() => {
    rs.clearAllMocks();
    mocks.applicationContextOptions = undefined;
    mocks.beginBuildOptions = undefined;
    mocks.deferCreate.mockReturnValue({
      zephyr_engine_defer: Promise.resolve({
        application_uid: 'org.project.vinext',
        start_new_build: rs.fn(),
        upload_assets: mocks.uploadAssets,
        build_finished: rs.fn(),
        build_failed: rs.fn(),
      }),
      zephyr_defer_create: mocks.zephyrDeferCreate,
    });
    mocks.collectOutputDirectoryAssets.mockImplementation(
      async (assets: Record<string, unknown>) => {
        assets['server/index.js'] = {
          content: Buffer.from('export default {}'),
          type: 'application/javascript',
        };
      }
    );
    mocks.detectEntrypointFromAssets.mockReturnValue('server/index.js');
    mocks.resolveVinextEntrypoint.mockReturnValue('server/index.js');
    mocks.resolveVinextOutputMounts.mockReturnValue([]);
    mocks.buildAssetsMap.mockReturnValue({
      asset: { path: 'server/index.js' },
    });
    mocks.zeBuildDashData.mockResolvedValue({ build: 'stats' });
    mocks.publish.mockResolvedValue(undefined);
  });

  it('rejects an unsupported untyped target before creating an engine', () => {
    expect(() => withZephyrVinext({ target: 'desktop' as never })).toThrow(
      'withZephyrVinext({ target }) must be one of'
    );
    expect(mocks.deferCreate).not.toHaveBeenCalled();
  });

  it('rejects the worker target and points to ze-cli', () => {
    // @ts-expect-error worker is publishable through ze-cli only
    const run = () => withZephyrVinext({ target: 'worker' });

    expect(run).toThrow(TypeError);
    expect(run).toThrow('withZephyrVinext({ target }) does not support "worker"');
    expect(run).toThrow('ze-cli');
  });

  it('rejects the retired tap-app target before creating an engine', () => {
    expect(() => withZephyrVinext({ target: 'tap-app' as never })).toThrow(
      'withZephyrVinext({ target }) must be one of'
    );
    expect(mocks.deferCreate).not.toHaveBeenCalled();
  });

  it('keeps accepting the web, ios and android targets', () => {
    expect(() => withZephyrVinext({ target: 'web' })).not.toThrow();
    expect(() => withZephyrVinext({ target: 'ios' })).not.toThrow();
    expect(() => withZephyrVinext({ target: 'android' })).not.toThrow();
  });

  it('forwards the configured target before the Vinext build session is initialized', async () => {
    const plugin = withZephyrVinext({ target: 'web' });
    plugin.configResolved?.({ root: '/workspace/web-app', plugins: [] } as never);

    await (plugin.buildApp as { handler: (builder: unknown) => Promise<void> }).handler({
      environments: {
        client: { isBuilt: true },
        ssr: { isBuilt: true },
      },
    });

    expect(mocks.zephyrDeferCreate).toHaveBeenCalledWith({
      builder: 'vite',
      context: '/workspace/web-app',
      target: 'web',
    });
    expect(mocks.collectOutputDirectoryAssets).toHaveBeenCalledWith(
      expect.any(Object),
      path.join('/workspace/web-app', 'dist'),
      { mounts: [] }
    );
    expect(mocks.injectRscAssetsManifest).toHaveBeenCalledWith(
      expect.any(Object),
      path.join('/workspace/web-app', 'dist'),
      undefined,
      { mounts: [] }
    );
  });

  it('collects environment output built outside the output root', async () => {
    const mounts = [
      {
        sourceDir: '/workspace/app/.cloudflare/output/v0/workers/default/bundle',
        snapshotDir: 'server',
      },
    ];
    mocks.resolveVinextOutputMounts.mockReturnValue(mounts);
    const rscConfig = { build: { outDir: mounts[0]?.sourceDir } };
    const plugin = withZephyrVinext();
    plugin.configResolved?.({ root: '/workspace/app', plugins: [] } as never);

    await (plugin.buildApp as { handler: (builder: unknown) => Promise<void> }).handler({
      environments: {
        rsc: { isBuilt: true, config: rscConfig },
      },
    });

    expect(mocks.resolveVinextOutputMounts).toHaveBeenCalledWith(
      path.join('/workspace/app', 'dist'),
      { rsc: rscConfig }
    );
    expect(mocks.collectOutputDirectoryAssets).toHaveBeenCalledWith(
      expect.any(Object),
      path.join('/workspace/app', 'dist'),
      { mounts }
    );
    expect(mocks.injectRscAssetsManifest).toHaveBeenCalledWith(
      expect.any(Object),
      path.join('/workspace/app', 'dist'),
      undefined,
      { mounts }
    );
  });

  it('publishes every federation container as an explicit CSR snapshot without selecting a legacy config', async () => {
    const mfConfigs = [
      {
        name: 'shell',
        filename: 'remotes/shell/remoteEntry.mjs',
        library: { type: 'module' },
      },
      {
        name: 'checkout',
        filename: 'remotes/checkout/remoteEntry.mjs',
        library: { type: 'module' },
      },
    ];
    const federation = [
      {
        name: 'shell',
        remote: 'remotes/shell/remoteEntry.mjs',
        library_type: 'module',
      },
      {
        name: 'checkout',
        remote: 'remotes/checkout/remoteEntry.mjs',
        library_type: 'module',
      },
    ];
    mocks.collectOutputDirectoryAssets.mockImplementation(
      async (assets: Record<string, unknown>) => {
        assets['remotes/shell/remoteEntry.mjs'] = {
          content: Buffer.from('export default {}'),
          type: 'application/javascript',
        };
      }
    );
    mocks.buildAssetsMap.mockReturnValue({
      remote: { path: 'remotes/shell/remoteEntry.mjs' },
    });
    const plugin = withZephyrVinext({ snapshotType: 'csr', mfConfigs, federation });
    plugin.configResolved?.({ root: '/workspace/web-app', plugins: [] } as never);

    await (plugin.buildApp as { handler: (builder: unknown) => Promise<void> }).handler({
      environments: {
        client: { isBuilt: true },
        ssr: { isBuilt: true },
        rsc: { isBuilt: true },
      },
    });

    expect(mocks.detectEntrypointFromAssets).not.toHaveBeenCalled();
    expect(mocks.resolveVinextEntrypoint).not.toHaveBeenCalled();
    expect(mocks.beginBuildOptions).toEqual(
      expect.objectContaining({
        participants: expect.arrayContaining([
          expect.objectContaining({ name: 'vinext-output', role: 'csr' }),
        ]),
      })
    );

    await mocks.applicationContextOptions?.publish({ assetsMap: {} });

    const upload = mocks.uploadAssets.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(upload).toMatchObject({ snapshotType: 'csr' });
    expect(upload).not.toHaveProperty('entrypoint');
    expect(upload.mfConfigs).toBe(mfConfigs);
    expect(upload).not.toHaveProperty('mfConfig');
    expect(upload.buildStats).toEqual({ build: 'stats', federation });
  });

  it('retains a complete singleton federation config for legacy consumers', async () => {
    const mfConfigs = [
      {
        name: 'shell',
        filename: 'remotes/shell/remoteEntry.mjs',
        library: { type: 'module' },
      },
    ];
    const federation = [
      {
        name: 'shell',
        remote: 'remotes/shell/remoteEntry.mjs',
        library_type: 'module',
      },
    ];
    const plugin = withZephyrVinext({ mfConfigs, federation });
    plugin.configResolved?.({ root: '/workspace/web-app', plugins: [] } as never);

    await (plugin.buildApp as { handler: (builder: unknown) => Promise<void> }).handler({
      environments: { server: { isBuilt: true } },
    });
    await mocks.applicationContextOptions?.publish({ assetsMap: {} });

    const upload = mocks.uploadAssets.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(upload.mfConfigs).toBe(mfConfigs);
    expect(upload.mfConfig).toBe(mfConfigs[0]);
    expect(upload.buildStats).toEqual({ build: 'stats', federation });
  });

  it('defaults to SSR transport with server entrypoint discovery', async () => {
    const plugin = withZephyrVinext();
    plugin.configResolved?.({ root: '/workspace/web-app', plugins: [] } as never);

    await (plugin.buildApp as { handler: (builder: unknown) => Promise<void> }).handler({
      environments: { server: { isBuilt: true } },
    });
    await mocks.applicationContextOptions?.publish({ assetsMap: {} });

    expect(mocks.detectEntrypointFromAssets).toHaveBeenCalled();
    expect(mocks.resolveVinextEntrypoint).toHaveBeenCalledWith(
      path.join('/workspace/web-app', 'dist'),
      'server/index.js',
      undefined
    );
    expect(mocks.beginBuildOptions).toEqual(
      expect.objectContaining({
        participants: expect.arrayContaining([
          expect.objectContaining({ name: 'vinext-output', role: 'ssr' }),
        ]),
      })
    );
    expect(mocks.uploadAssets).toHaveBeenCalledWith(
      expect.objectContaining({
        snapshotType: 'ssr',
        entrypoint: 'server/index.js',
      })
    );
  });
});
