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
//     Then the target is forwarded and the Rspress rewrite still runs
//
// The remaining scenarios in this file cover the plugin lifecycle and are described by the test names.
import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { Mock } from '@rstest/core';

import path from 'node:path';
import { ZephyrEngine, handleGlobalError } from 'zephyr-agent';
import { setupZeDeploy } from '../internal/assets/setupZeDeploy';
import { rewriteRspressModuleFederationAssets } from '../internal/assets/rewriteRspressModuleFederationAssets';
import { showFiles } from '../internal/files/showFiles';
import { walkFiles } from '../internal/files/walkFiles';
import { zephyrRspressSSGPlugin } from '../zephyrRspressSSGPlugin';

rs.mock('zephyr-agent', () => {
  return {
    ZephyrEngine: {
      defer_create: rs.fn(),
    },
    ze_log: {
      upload: rs.fn(),
    },
    handleGlobalError: rs.fn(),
  };
});

rs.mock('../internal/files/walkFiles', () => ({
  walkFiles: rs.fn(),
}));

rs.mock('../internal/files/showFiles', () => ({
  showFiles: rs.fn(),
}));

rs.mock('../internal/assets/setupZeDeploy', () => ({
  setupZeDeploy: rs.fn(),
}));

rs.mock('../internal/assets/rewriteRspressModuleFederationAssets', () => ({
  rewriteRspressModuleFederationAssets: rs.fn(),
}));

describe('zephyrRspressSSGPlugin', () => {
  const mockZephyrDefer = rs.fn();
  const mockEngine = Promise.resolve({ engine: 'mock' });

  beforeEach(() => {
    rs.clearAllMocks();

    (ZephyrEngine.defer_create as Mock).mockReturnValue({
      zephyr_engine_defer: mockEngine,
      zephyr_defer_create: mockZephyrDefer,
    });
  });

  it('should call zephyr_defer_create with correct context', () => {
    zephyrRspressSSGPlugin({ outDir: 'custom-out' });

    expect(ZephyrEngine.defer_create).toHaveBeenCalled();
    expect(mockZephyrDefer).toHaveBeenCalledWith({
      builder: 'rspack',
      context: path.resolve(),
    });
  });

  it('rejects an unsupported untyped target before creating an SSG engine', () => {
    expect(() =>
      zephyrRspressSSGPlugin({ outDir: 'custom-out' }, { target: 'desktop' as never })
    ).toThrow('zephyrRspressSSGPlugin({ target }) must be one of');
    expect(ZephyrEngine.defer_create).not.toHaveBeenCalled();
  });

  it('rejects the worker target and points to ze-cli before creating an SSG engine', () => {
    // @ts-expect-error worker is publishable through ze-cli only
    const run = () =>
      zephyrRspressSSGPlugin({ outDir: 'custom-out' }, { target: 'worker' });

    expect(run).toThrow(TypeError);
    expect(run).toThrow('zephyrRspressSSGPlugin({ target }) does not support "worker"');
    expect(run).toThrow('ze-cli');
    expect(ZephyrEngine.defer_create).not.toHaveBeenCalled();
  });

  it('rejects the retired tap-app target before creating an SSG engine', () => {
    expect(() =>
      zephyrRspressSSGPlugin({ outDir: 'custom-out' }, { target: 'tap-app' as never })
    ).toThrow(
      'zephyrRspressSSGPlugin({ target }) must be one of web, ios, android; received "tap-app".'
    );
    expect(ZephyrEngine.defer_create).not.toHaveBeenCalled();
  });

  it('forwards the target through the SSG engine creation path', () => {
    zephyrRspressSSGPlugin({ outDir: 'custom-out' }, { target: 'ios' });

    expect(mockZephyrDefer).toHaveBeenCalledWith({
      builder: 'rspack',
      context: path.resolve(),
      target: 'ios',
    });
  });

  it('should show files and run setupZeDeploy if files are found', async () => {
    const mockFiles = ['index.html', 'main.js'];
    (walkFiles as Mock).mockResolvedValue(mockFiles);

    const plugin = zephyrRspressSSGPlugin({ outDir: 'dist' });
    await plugin.afterBuild?.();

    expect(walkFiles).toHaveBeenCalledWith(path.resolve('dist'));
    expect(rewriteRspressModuleFederationAssets).toHaveBeenCalledWith(
      path.resolve('dist'),
      mockFiles
    );
    expect(showFiles).toHaveBeenCalledWith(path.resolve('dist'), mockFiles);
    expect(setupZeDeploy).toHaveBeenCalledWith({
      deferEngine: mockEngine,
      outDir: path.resolve('dist'),
      files: mockFiles,
    });
  });

  it.each(['web', 'ios', 'android'] as const)(
    'rewrites Rspress federation assets for the %s target',
    async (target) => {
      const mockFiles = ['index.html', 'remoteEntry.js'];
      (walkFiles as Mock).mockResolvedValue(mockFiles);

      const plugin = zephyrRspressSSGPlugin({ outDir: 'dist' }, { target });
      await plugin.afterBuild?.();

      expect(walkFiles).toHaveBeenCalledWith(path.resolve('dist'));
      expect(rewriteRspressModuleFederationAssets).toHaveBeenCalledWith(
        path.resolve('dist'),
        mockFiles
      );
    }
  );

  it('forwards every federation configuration to the SSG deployment', async () => {
    const mockFiles = ['index.html', 'remoteEntry.js', 'static/ssg-node.js'];
    const mfConfig = [
      {
        name: 'RspackModuleFederationPlugin',
        apply() {},
        _options: { name: 'docs', filename: 'remoteEntry.js' },
      },
      {
        name: 'RspackModuleFederationPlugin',
        apply() {},
        _options: { name: 'docs_worker', filename: 'static/worker/remoteEntry.js' },
      },
    ];
    (walkFiles as Mock).mockResolvedValue(mockFiles);

    const plugin = zephyrRspressSSGPlugin({ outDir: 'dist' }, { mfConfig });
    await plugin.afterBuild?.();

    expect(setupZeDeploy).toHaveBeenCalledWith(
      expect.objectContaining({
        deferEngine: mockEngine,
        outDir: path.resolve('dist'),
        files: mockFiles,
        mfConfig,
      })
    );
  });

  it('routes afterBuild failures through the global error policy', async () => {
    const err = new Error('walk failed');
    (walkFiles as Mock).mockRejectedValue(err);

    const plugin = zephyrRspressSSGPlugin({ outDir: 'dist' });
    await plugin.afterBuild?.();

    expect(handleGlobalError).toHaveBeenCalledWith(err);
  });

  it('aborts publication and rolls back when a configured afterBuild hook fails', async () => {
    const error = new Error('sitemap generation failed');
    const buildFailed = rs.fn();
    (ZephyrEngine.defer_create as Mock).mockReturnValueOnce({
      zephyr_engine_defer: Promise.resolve({
        hasActiveBuild: true,
        build_failed: buildFailed,
      }),
      zephyr_defer_create: mockZephyrDefer,
    });
    const sibling = {
      name: 'sitemap',
      afterBuild: (_config: object, _isProd: boolean) => Promise.reject(error),
    };
    const config = { outDir: 'dist', plugins: [sibling] };
    const plugin = zephyrRspressSSGPlugin(config);
    await plugin.beforeBuild?.(config, true);

    const results = await Promise.allSettled([
      sibling.afterBuild(config, true),
      plugin.afterBuild?.(config, true),
    ]);

    expect(walkFiles).not.toHaveBeenCalled();
    expect(setupZeDeploy).not.toHaveBeenCalled();
    expect(buildFailed).toHaveBeenCalledOnce();
    expect(handleGlobalError).toHaveBeenCalledWith(error);
    expect(results[0]).toEqual({ status: 'rejected', reason: error });
  });
});
