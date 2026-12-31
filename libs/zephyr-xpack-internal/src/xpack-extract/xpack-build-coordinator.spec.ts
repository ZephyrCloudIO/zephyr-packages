import { describe, expect, it, rs } from '@rstest/core';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { ZeBuildAssetsMap, ZephyrEngine } from 'zephyr-agent';
import type { ZephyrBuildStats } from 'zephyr-edge-contract';
import { coordinateXPackCompilers } from './multi-compiler-coordinator';
import { XPackBuildCoordinator } from './xpack-build-coordinator';
import type { XPackParticipantDependencyPaths } from './xpack-build-coordinator';

function asset(path: string, hash: string): ZeBuildAssetsMap {
  return {
    [hash]: { path, hash, extname: '.js', size: 1, buffer: 'x' },
  };
}

function engine(): ZephyrEngine {
  return {
    application_uid: 'multi-compiler.test',
    buildProperties: { output: './dist' },
    env: { target: 'web' },
    start_new_build: rs.fn(async () => undefined),
    upload_assets: rs.fn(async () => undefined),
    build_finished: rs.fn(async () => undefined),
    build_failed: rs.fn(),
  } as unknown as ZephyrEngine;
}

const stats = {
  version: 'snapshot-1',
  app: { buildId: 'build-1' },
} as ZephyrBuildStats;

function dependencyPaths(
  files: readonly string[],
  contexts: readonly string[] = []
): XPackParticipantDependencyPaths {
  return {
    fileDependencies: files,
    contextDependencies: contexts,
    missingDependencies: [],
  };
}

describe('XPackBuildCoordinator', () => {
  it('stores one normalized application base shared by every compiler', () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);

    coordinator.registerParticipantBaseHref('client', '/docs/');
    coordinator.registerParticipantBaseHref('server', 'docs');

    expect(zephyrEngine.buildProperties.baseHref).toBe('docs');
  });

  it('normalizes missing and root compiler bases to the same empty application base', () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);

    coordinator.registerParticipantBaseHref('client', undefined);
    coordinator.registerParticipantBaseHref('server', '/');

    expect(zephyrEngine.buildProperties.baseHref).toBe('');
  });

  it('rejects conflicting compiler bases before a coordinated build starts', () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);

    coordinator.registerParticipantBaseHref('client', '/docs/');

    expect(() => coordinator.registerParticipantBaseHref('server', '/admin/')).toThrow(
      'conflicting application bases'
    );
    expect(zephyrEngine.upload_assets).not.toHaveBeenCalled();
  });

  it('publishes one merged snapshot only after every compiler completes', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(
      zephyrEngine,
      [
        { name: 'client', role: 'client' },
        { name: 'server', role: 'server' },
      ],
      { snapshotType: 'ssr', entrypoint: 'server/index.js' }
    );

    await coordinator.contribute({
      participant: 'client',
      assetsMap: asset('client/app.js', 'client-hash'),
      buildStats: stats,
      mfConfigs: [{ name: 'client' }],
    });
    expect(zephyrEngine.upload_assets).not.toHaveBeenCalled();

    await coordinator.contribute({
      participant: 'server',
      assetsMap: asset('server/index.js', 'server-hash'),
      buildStats: stats,
      mfConfigs: [{ name: 'server' }],
    });

    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(1);
    expect(zephyrEngine.upload_assets).toHaveBeenCalledWith(
      expect.objectContaining({
        assetsMap: expect.objectContaining({
          'client-hash': expect.objectContaining({ path: 'client/app.js' }),
          'server-hash': expect.objectContaining({ path: 'server/index.js' }),
        }),
        snapshotType: 'ssr',
        entrypoint: 'server/index.js',
        mfConfigs: [{ name: 'client' }, { name: 'server' }],
      })
    );
    expect(zephyrEngine.build_finished).toHaveBeenCalledTimes(1);
  });

  it('retains every federation config from every compiler in the merged snapshot', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'desktop' },
      { name: 'background' },
    ]);

    await coordinator.contribute({
      participant: 'desktop',
      assetsMap: asset('targets/desktop/remoteEntry.mjs', 'desktop-hash'),
      buildStats: {
        ...stats,
        federation: [
          { name: 'desktop', remote: 'targets/desktop/remoteEntry.mjs' },
          { name: 'mobile', remote: 'targets/mobile/remoteEntry.mjs' },
        ],
      },
      mfConfigs: [
        { name: 'desktop', filename: 'targets/desktop/remoteEntry.mjs' },
        { name: 'mobile', filename: 'targets/mobile/remoteEntry.mjs' },
      ],
    });

    await coordinator.contribute({
      participant: 'background',
      assetsMap: asset('targets/worker/remoteEntry.mjs', 'worker-hash'),
      buildStats: {
        ...stats,
        federation: [{ name: 'worker', remote: 'targets/worker/remoteEntry.mjs' }],
      },
      mfConfigs: [{ name: 'worker', filename: 'targets/worker/remoteEntry.mjs' }],
    });

    expect(zephyrEngine.upload_assets).toHaveBeenCalledWith(
      expect.objectContaining({
        mfConfigs: [
          { name: 'desktop', filename: 'targets/desktop/remoteEntry.mjs' },
          { name: 'mobile', filename: 'targets/mobile/remoteEntry.mjs' },
          { name: 'worker', filename: 'targets/worker/remoteEntry.mjs' },
        ],
        buildStats: expect.objectContaining({
          federation: [
            { name: 'desktop', remote: 'targets/desktop/remoteEntry.mjs' },
            { name: 'mobile', remote: 'targets/mobile/remoteEntry.mjs' },
            { name: 'worker', remote: 'targets/worker/remoteEntry.mjs' },
          ],
        }),
      })
    );
  });

  it('deduplicates matching federation config copies across compilers', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);
    const mfConfig = {
      name: 'shared',
      filename: 'targets/shared/remoteEntry.mjs',
      library: { type: 'module' },
    };
    const federation = {
      name: 'shared',
      remote: 'targets/shared/remoteEntry.mjs',
      library_type: 'module',
    };

    await coordinator.contribute({
      participant: 'client',
      assetsMap: asset('client/app.js', 'client-hash'),
      buildStats: { ...stats, federation: [federation] },
      mfConfigs: [mfConfig],
    });
    await coordinator.contribute({
      participant: 'server',
      assetsMap: asset('server/app.js', 'server-hash'),
      buildStats: { ...stats, federation: [{ ...federation }] },
      mfConfigs: [{ ...mfConfig, library: { type: 'module' } }],
    });

    expect(zephyrEngine.upload_assets).toHaveBeenCalledWith(
      expect.objectContaining({
        mfConfig,
        mfConfigs: [mfConfig],
        buildStats: expect.objectContaining({ federation: [federation] }),
      })
    );
  });

  it('rejects conflicting federation configs that claim the same container name', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'desktop' },
      { name: 'worker' },
    ]);

    await coordinator.contribute({
      participant: 'desktop',
      assetsMap: asset('desktop/app.js', 'desktop-hash'),
      buildStats: stats,
      mfConfigs: [{ name: 'app', filename: 'targets/desktop/remoteEntry.mjs' }],
    });

    await expect(
      coordinator.contribute({
        participant: 'worker',
        assetsMap: asset('worker/app.js', 'worker-hash'),
        buildStats: stats,
        mfConfigs: [{ name: 'app', filename: 'targets/worker/remoteEntry.mjs' }],
      })
    ).rejects.toThrow('Conflicting Module Federation configuration for name:app.');
    expect(zephyrEngine.upload_assets).not.toHaveBeenCalled();
  });

  it('describes a container once when a server compiler builds its Node copy', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'web', role: 'client' },
      { name: 'node', role: 'server' },
    ]);
    const mfConfig = {
      name: 'product',
      filename: 'remoteEntry.js',
      exposes: { './ProductCard': './src/ProductCard.tsx' },
    };
    const federation = {
      name: 'product',
      remote: 'remoteEntry.js',
      mf_manifest: 'mf-manifest.json',
    };

    await coordinator.contribute({
      participant: 'web',
      assetsMap: asset('remoteEntry.js', 'web-hash'),
      buildStats: { ...stats, federation: [federation] },
      mfConfigs: [mfConfig],
    });
    await coordinator.contribute({
      participant: 'node',
      assetsMap: asset('server/remoteEntry.js', 'node-hash'),
      buildStats: {
        ...stats,
        federation: [{ ...federation, library_type: 'commonjs-module' }],
      },
      mfConfigs: [
        {
          ...mfConfig,
          library: { type: 'commonjs-module' },
          runtimePlugins: ['@module-federation/node/runtimePlugin'],
          dts: false,
          dev: false,
        },
      ],
    });

    expect(zephyrEngine.upload_assets).toHaveBeenCalledWith(
      expect.objectContaining({
        mfConfig,
        mfConfigs: [mfConfig],
        buildStats: expect.objectContaining({ federation: [federation] }),
      })
    );
  });

  it('keeps metadata for a container only a server compiler builds', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'web', role: 'client' },
      { name: 'node', role: 'server' },
    ]);

    await coordinator.contribute({
      participant: 'web',
      assetsMap: asset('remoteEntry.js', 'web-hash'),
      buildStats: { ...stats, federation: [{ name: 'product' }] },
      mfConfigs: [{ name: 'product', filename: 'remoteEntry.js' }],
    });
    await coordinator.contribute({
      participant: 'node',
      assetsMap: asset('server/remoteEntry.js', 'node-hash'),
      buildStats: { ...stats, federation: [{ name: 'renderer' }] },
      mfConfigs: [{ name: 'renderer', filename: 'rendererEntry.js' }],
    });

    expect(zephyrEngine.upload_assets).toHaveBeenCalledWith(
      expect.objectContaining({
        mfConfigs: [
          { name: 'product', filename: 'remoteEntry.js' },
          { name: 'renderer', filename: 'rendererEntry.js' },
        ],
        buildStats: expect.objectContaining({
          federation: [{ name: 'product' }, { name: 'renderer' }],
        }),
      })
    );
  });

  it('rejects cross-compiler path collisions before uploading', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);

    await coordinator.contribute({
      participant: 'client',
      assetsMap: asset('main.js', 'client-hash'),
      buildStats: stats,
    });
    await expect(
      coordinator.contribute({
        participant: 'server',
        assetsMap: asset('main.js', 'server-hash'),
        buildStats: stats,
      })
    ).rejects.toThrow('Conflicting assets');
    expect(zephyrEngine.upload_assets).not.toHaveBeenCalled();
  });

  it('rejects an SSR entrypoint that was not emitted', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(
      zephyrEngine,
      [{ name: 'client' }, { name: 'server' }],
      { snapshotType: 'ssr', entrypoint: 'server/missing.js' }
    );

    await coordinator.contribute({
      participant: 'client',
      assetsMap: asset('client/app.js', 'client-hash'),
      buildStats: stats,
    });
    await expect(
      coordinator.contribute({
        participant: 'server',
        assetsMap: asset('server/index.js', 'server-hash'),
        buildStats: stats,
      })
    ).rejects.toThrow('was not emitted');
    expect(zephyrEngine.upload_assets).not.toHaveBeenCalled();
  });

  it('publishes isolated watch generations and starts one new engine build', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);

    for (const generation of [0, 1]) {
      coordinator.beginParticipant('client', generation);
      coordinator.beginParticipant('server', generation);
      await coordinator.contribute({
        participant: 'client',
        generation,
        assetsMap: asset(`client/app-${generation}.js`, `client-${generation}`),
        buildStats: stats,
      });
      await coordinator.contribute({
        participant: 'server',
        generation,
        assetsMap: asset(`server/app-${generation}.js`, `server-${generation}`),
        buildStats: stats,
      });
    }

    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(2);
    expect(zephyrEngine.build_finished).toHaveBeenCalledTimes(2);
    expect(zephyrEngine.start_new_build).toHaveBeenCalledTimes(1);
    expect(zephyrEngine.upload_assets).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        assetsMap: expect.objectContaining({
          'client-1': expect.objectContaining({ path: 'client/app-1.js' }),
          'server-1': expect.objectContaining({ path: 'server/app-1.js' }),
        }),
      })
    );
  });

  it('prepares one watch build identity before coordinated metadata is derived', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);

    coordinator.beginParticipant('client', 0);
    coordinator.beginParticipant('server', 0);
    await coordinator.contribute({
      participant: 'client',
      generation: 0,
      assetsMap: asset('client/old.js', 'client-old'),
      buildStats: stats,
    });
    await coordinator.contribute({
      participant: 'server',
      generation: 0,
      assetsMap: asset('server/old.js', 'server-old'),
      buildStats: stats,
    });

    coordinator.beginParticipant('client', 1);
    coordinator.beginParticipant('server', 1);
    await Promise.all([
      coordinator.prepareParticipant('client', 1),
      coordinator.prepareParticipant('server', 1),
    ]);

    expect(zephyrEngine.start_new_build).toHaveBeenCalledTimes(1);
    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(1);
  });

  it('carries forward an unchanged server when only the client rebuilds', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);

    coordinator.beginParticipant('client', 0);
    coordinator.beginParticipant('server', 0);
    await coordinator.contribute({
      participant: 'client',
      generation: 0,
      assetsMap: asset('client/old.js', 'client-old'),
      buildStats: stats,
    });
    await coordinator.contribute({
      participant: 'server',
      generation: 0,
      assetsMap: asset('server/unchanged.js', 'server-unchanged'),
      buildStats: stats,
    });

    coordinator.beginParticipant('client', 1);
    await coordinator.contribute({
      participant: 'client',
      generation: 1,
      assetsMap: asset('client/new.js', 'client-new'),
      buildStats: stats,
    });

    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(2);
    expect(zephyrEngine.upload_assets).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        assetsMap: {
          'client-new': expect.objectContaining({ path: 'client/new.js' }),
          'server-unchanged': expect.objectContaining({
            path: 'server/unchanged.js',
          }),
        },
      })
    );
    expect(zephyrEngine.start_new_build).toHaveBeenCalledTimes(1);
  });

  it('refreshes carried stats when only a non-first compiler rebuilds', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);
    const previousStats = {
      version: 'snapshot-1',
      app: { buildId: 'build-1' },
    } as ZephyrBuildStats;
    const currentStats = {
      version: 'snapshot-2',
      app: { buildId: 'build-2' },
    } as ZephyrBuildStats;

    coordinator.beginParticipant('client', 0);
    coordinator.beginParticipant('server', 0);
    await coordinator.contribute({
      participant: 'client',
      generation: 0,
      assetsMap: asset('client/unchanged.js', 'client-unchanged'),
      buildStats: previousStats,
    });
    await coordinator.contribute({
      participant: 'server',
      generation: 0,
      assetsMap: asset('server/old.js', 'server-old'),
      buildStats: previousStats,
    });

    coordinator.beginParticipant('server', 1);
    await coordinator.contribute({
      participant: 'server',
      generation: 1,
      assetsMap: asset('server/new.js', 'server-new'),
      buildStats: currentStats,
    });

    expect(zephyrEngine.upload_assets).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        buildStats: expect.objectContaining({
          version: 'snapshot-2',
          app: expect.objectContaining({ buildId: 'build-2' }),
        }),
      })
    );
  });

  it('holds a sequential watch batch until every invalidated compiler contributes', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);

    coordinator.beginParticipant('client', 0);
    coordinator.beginParticipant('server', 0);
    await coordinator.contribute({
      participant: 'client',
      generation: 0,
      assetsMap: asset('client/old.js', 'client-old'),
      buildStats: stats,
    });
    await coordinator.contribute({
      participant: 'server',
      generation: 0,
      assetsMap: asset('server/old.js', 'server-old'),
      buildStats: stats,
    });

    // Both invalidations are known before parallelism=1 starts the first child.
    coordinator.beginBatch(['client', 'server']);
    coordinator.beginParticipant('client', 1);
    await coordinator.contribute({
      participant: 'client',
      generation: 1,
      assetsMap: asset('client/new.js', 'client-new'),
      buildStats: stats,
    });
    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(1);

    // The server starts only after the client hook has completed.
    coordinator.beginParticipant('server', 1);
    await coordinator.contribute({
      participant: 'server',
      generation: 1,
      assetsMap: asset('server/new.js', 'server-new'),
      buildStats: stats,
    });
    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(2);
    expect(zephyrEngine.upload_assets).toHaveBeenLastCalledWith(
      expect.objectContaining({
        assetsMap: expect.objectContaining({
          'client-new': expect.any(Object),
          'server-new': expect.any(Object),
        }),
      })
    );

    // A later client-only batch legitimately reuses the last successful server.
    coordinator.beginBatch(['client']);
    coordinator.beginParticipant('client', 2);
    await coordinator.contribute({
      participant: 'client',
      generation: 2,
      assetsMap: asset('client/latest.js', 'client-latest'),
      buildStats: stats,
    });
    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(3);
    expect(zephyrEngine.upload_assets).toHaveBeenLastCalledWith(
      expect.objectContaining({
        assetsMap: expect.objectContaining({
          'client-latest': expect.any(Object),
          'server-new': expect.any(Object),
        }),
      })
    );
  });

  it('uses dependency metadata before a late sibling invalid hook can publish stale output', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);
    const sharedFile = '/repo/src/shared.ts';
    const clientDependencies = dependencyPaths([sharedFile, '/repo/src/client.ts']);
    const serverDependencies = dependencyPaths([sharedFile, '/repo/src/server.ts']);

    coordinator.beginParticipant('client', 0);
    coordinator.beginParticipant('server', 0);
    await coordinator.contribute({
      participant: 'client',
      generation: 0,
      assetsMap: asset('client/old.js', 'client-old'),
      buildStats: stats,
      dependencyPaths: clientDependencies,
    });
    await coordinator.contribute({
      participant: 'server',
      generation: 0,
      assetsMap: asset('server/old.js', 'server-old'),
      buildStats: stats,
      dependencyPaths: serverDependencies,
    });

    // Production ordering with parallelism=1: only the client invalid hook has fired.
    coordinator.invalidateParticipant('client', sharedFile);
    coordinator.beginParticipant('client', 1);
    await coordinator.contribute({
      participant: 'client',
      generation: 1,
      assetsMap: asset('client/new.js', 'client-new'),
      buildStats: stats,
      dependencyPaths: clientDependencies,
    });
    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(1);

    // The server hook and compilation arrive only after the client has contributed.
    coordinator.invalidateParticipant('server', sharedFile);
    coordinator.beginParticipant('server', 1);
    await coordinator.contribute({
      participant: 'server',
      generation: 1,
      assetsMap: asset('server/new.js', 'server-new'),
      buildStats: stats,
      dependencyPaths: serverDependencies,
    });

    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(2);
    expect(zephyrEngine.upload_assets).toHaveBeenLastCalledWith(
      expect.objectContaining({
        assetsMap: expect.objectContaining({
          'client-new': expect.any(Object),
          'server-new': expect.any(Object),
        }),
      })
    );
  });

  it('waits only for siblings with newer sources when the filename is unknown', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'ze-coordinator-'));
    const server = path.join(directory, 'server.ts');
    await writeFile(server, '');
    await utimes(server, new Date(0), new Date(0));
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);
    const compile = async (participant: string, generation: number, file: string) => {
      coordinator.beginParticipant(participant, generation);
      await coordinator.contribute({
        participant,
        generation,
        assetsMap: asset(`${participant}.js`, `${participant}-${generation}`),
        buildStats: stats,
        dependencyPaths: dependencyPaths([file]),
      });
    };

    try {
      await compile('client', 0, '/repo/client.ts');
      await compile('server', 0, server);
      expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(1);

      coordinator.invalidateParticipant('client', null);
      await compile('client', 1, '/repo/client.ts');
      expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(2);

      const later = new Date(Date.now() + 1_000);
      await utimes(server, later, later);
      coordinator.invalidateParticipant('client', null);
      await compile('client', 2, '/repo/client.ts');
      expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(2);

      await compile('server', 1, server);
      expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(3);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails the shared session and resets the engine when a compiler fails', () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);
    coordinator.beginParticipant('client', 0);

    coordinator.failParticipant('client', new Error('compile failed'));

    expect(zephyrEngine.build_failed).toHaveBeenCalledTimes(1);
    expect(zephyrEngine.upload_assets).not.toHaveBeenCalled();
  });

  it('rejects late siblings from a failed batch instead of publishing stale output', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);
    const sharedFile = '/repo/src/shared.ts';
    const dependencies = dependencyPaths([sharedFile]);

    coordinator.beginParticipant('client', 0);
    coordinator.beginParticipant('server', 0);
    await coordinator.contribute({
      participant: 'client',
      generation: 0,
      assetsMap: asset('client/old.js', 'client-old'),
      buildStats: stats,
      dependencyPaths: dependencies,
    });
    await coordinator.contribute({
      participant: 'server',
      generation: 0,
      assetsMap: asset('server/old.js', 'server-old'),
      buildStats: stats,
      dependencyPaths: dependencies,
    });

    coordinator.invalidateParticipant('client', sharedFile);
    coordinator.beginParticipant('client', 1);
    coordinator.failParticipant('client', new Error('client compilation failed'));

    expect(() => coordinator.beginParticipant('server', 1)).toThrow(
      'client compilation failed'
    );
    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(1);

    coordinator.invalidateParticipant('client', sharedFile);
    coordinator.beginParticipant('client', 2);
    await coordinator.contribute({
      participant: 'client',
      generation: 2,
      assetsMap: asset('client/recovered.js', 'client-recovered'),
      buildStats: stats,
      dependencyPaths: dependencies,
    });
    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(1);

    coordinator.invalidateParticipant('server', sharedFile);
    coordinator.beginParticipant('server', 2);
    await coordinator.contribute({
      participant: 'server',
      generation: 2,
      assetsMap: asset('server/recovered.js', 'server-recovered'),
      buildStats: stats,
      dependencyPaths: dependencies,
    });

    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(2);
    expect(zephyrEngine.upload_assets).toHaveBeenLastCalledWith(
      expect.objectContaining({
        assetsMap: expect.objectContaining({
          'client-recovered': expect.any(Object),
          'server-recovered': expect.any(Object),
        }),
      })
    );
  });

  describe('when a participant has compile errors', () => {
    const compileErrors = new Error('the client compilation has errors');
    const files = { client: '/repo/src/client.ts', server: '/repo/src/server.ts' };
    type Name = keyof typeof files;

    function setup() {
      const zephyrEngine = engine();
      const coordinator = new XPackBuildCoordinator(zephyrEngine, [
        { name: 'client' },
        { name: 'server' },
      ]);
      return {
        zephyrEngine,
        coordinator,
        edit: (name: Name, generation: number) => {
          coordinator.invalidateParticipant(name, files[name]);
          coordinator.beginParticipant(name, generation);
        },
        finish: async (name: Name, generation: number) => {
          await coordinator.prepareParticipant(name, generation);
          return coordinator.contribute({
            participant: name,
            generation,
            assetsMap: asset(`${name}/${generation}.js`, `${name}-${generation}`),
            buildStats: stats,
            dependencyPaths: dependencyPaths([files[name]]),
          });
        },
        published: () =>
          rs
            .mocked(zephyrEngine.upload_assets)
            .mock.calls.map(([{ assetsMap }]) => Object.keys(assetsMap).sort()),
      };
    }

    it('publishes the correction with a sibling that finished during the errors', async () => {
      const { zephyrEngine, coordinator, edit, finish, published } = setup();
      coordinator.beginParticipant('client', 0);
      coordinator.beginParticipant('server', 0);
      coordinator.skipParticipant('client', compileErrors);

      expect(await finish('server', 0)).toBe(false);
      expect(zephyrEngine.start_new_build).not.toHaveBeenCalled();
      // The remote log must show the code of this error, not of the session wrapper.
      expect(rs.mocked(zephyrEngine.build_failed).mock.calls).toEqual([[compileErrors]]);

      edit('client', 1);
      expect(await finish('client', 1)).toBe(true);
      expect(published()).toEqual([['client-1', 'server-0']]);
    });

    it('waits for a sibling that still compiles when the correction finishes', async () => {
      const { coordinator, edit, finish, published } = setup();
      coordinator.beginParticipant('client', 0);
      coordinator.beginParticipant('server', 0);
      coordinator.skipParticipant('client', compileErrors);

      edit('client', 1);
      expect(await finish('client', 1)).toBe(false);
      edit('client', 2);
      expect(await finish('client', 2)).toBe(false);
      expect(published()).toEqual([]);

      expect(await finish('server', 0)).toBe(true);
      expect(published()).toEqual([['client-2', 'server-0']]);
    });

    it('publishes the identity of the correction with a sibling that had none', async () => {
      const { zephyrEngine, coordinator, edit, finish } = setup();
      coordinator.beginParticipant('client', 0);
      coordinator.beginParticipant('server', 0);
      coordinator.skipParticipant('client', compileErrors);
      // The server computes its stats now, while no build is active.
      await coordinator.prepareParticipant('server', 0);
      edit('client', 1);
      Object.assign(zephyrEngine, {
        snapshotId: Promise.resolve('snapshot-2'),
        build_id: Promise.resolve('build-2'),
      });

      await coordinator.contribute({
        participant: 'server',
        generation: 0,
        assetsMap: asset('server/0.js', 'server-0'),
        buildStats: { ...stats, version: null, app: { buildId: null } } as never,
        dependencyPaths: dependencyPaths([files.server]),
      });
      expect(await finish('client', 1)).toBe(true);

      expect(zephyrEngine.upload_assets).toHaveBeenCalledWith(
        expect.objectContaining({
          buildStats: expect.objectContaining({
            version: 'snapshot-2',
            app: expect.objectContaining({ buildId: 'build-2' }),
          }),
        })
      );
    });

    it.each([
      { changed: 'directory', publishes: true },
      { changed: 'file', publishes: false },
    ])(
      'uses the output of a sibling after a newer $changed: $publishes',
      async ({ changed, publishes }) => {
        const directory = await mkdtemp(path.join(tmpdir(), 'ze-coordinator-'));
        const file = path.join(directory, 'shared.ts');
        await writeFile(file, '');
        const { coordinator, edit, finish, published } = setup();
        const server = (generation: number) =>
          coordinator.contribute({
            participant: 'server',
            generation,
            assetsMap: asset(`server/${generation}.js`, `server-${generation}`),
            buildStats: stats,
            // webpack lists directories as file dependencies too.
            dependencyPaths: dependencyPaths([directory, file]),
          });
        const past = new Date(Date.now() - 60_000);
        const future = new Date(Date.now() + 60_000);
        await utimes(file, past, changed === 'file' ? future : past);
        await utimes(directory, past, changed === 'directory' ? future : past);

        coordinator.beginParticipant('client', 0);
        coordinator.beginParticipant('server', 0);
        coordinator.skipParticipant('client', compileErrors);
        edit('client', 1);
        expect(await finish('client', 1)).toBe(false);
        expect(await server(0)).toBe(publishes);

        if (!publishes) {
          coordinator.invalidateParticipant('server', file);
          coordinator.beginParticipant('server', 1);
          expect(await server(1)).toBe(true);
        } else {
          // Only the client compiles again after a change in the directory.
          coordinator.invalidateParticipant('client', directory);
          coordinator.beginParticipant('client', 2);
          expect(await finish('client', 2)).toBe(true);
        }
        expect(published()).toEqual(
          publishes
            ? [
                ['client-1', 'server-0'],
                ['client-2', 'server-0'],
              ]
            : [['client-1', 'server-1']]
        );
        await rm(directory, { recursive: true, force: true });
      }
    );

    it('accepts a sibling that still compiles when a correction compiles twice', async () => {
      const { coordinator, edit, finish, published } = setup();
      coordinator.beginParticipant('client', 0);
      coordinator.skipParticipant('client', compileErrors);
      edit('server', 0);
      edit('client', 1);
      edit('client', 2);

      expect(await finish('client', 2)).toBe(false);
      expect(await finish('server', 0)).toBe(true);
      expect(published()).toEqual([['client-2', 'server-0']]);
    });

    it('waits for both corrections when both participants have errors', async () => {
      const { zephyrEngine, coordinator, edit, finish, published } = setup();
      coordinator.beginParticipant('client', 0);
      coordinator.skipParticipant('client', compileErrors);
      coordinator.beginParticipant('server', 0);
      coordinator.skipParticipant('server', compileErrors);
      expect(zephyrEngine.build_failed).toHaveBeenCalledTimes(1);

      edit('server', 1);
      expect(await finish('server', 1)).toBe(false);
      edit('client', 1);
      expect(await finish('client', 1)).toBe(true);
      expect(published()).toEqual([['client-1', 'server-1']]);
    });

    it('does not publish old output while the errors remain', async () => {
      const { coordinator, edit, finish, published } = setup();
      coordinator.beginParticipant('client', 0);
      coordinator.beginParticipant('server', 0);
      await finish('client', 0);
      await finish('server', 0);

      edit('client', 1);
      coordinator.skipParticipant('client', compileErrors);
      edit('server', 1);
      expect(await finish('server', 1)).toBe(false);
      expect(published()).toHaveLength(1);

      edit('client', 2);
      expect(await finish('client', 2)).toBe(true);
      expect(published()[1]).toEqual(['client-2', 'server-1']);

      edit('server', 2);
      expect(await finish('server', 2)).toBe(true);
      expect(published()[2]).toEqual(['client-2', 'server-2']);
    });
  });

  it('invalidates transitive MultiCompiler dependents from the config graph', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server', dependencies: ['client'] },
    ]);

    coordinator.beginParticipant('client', 0);
    coordinator.beginParticipant('server', 0);
    await coordinator.contribute({
      participant: 'client',
      generation: 0,
      assetsMap: asset('client/old.js', 'client-old'),
      buildStats: stats,
      dependencyPaths: dependencyPaths(['/repo/src/client.ts']),
    });
    await coordinator.contribute({
      participant: 'server',
      generation: 0,
      assetsMap: asset('server/old.js', 'server-old'),
      buildStats: stats,
      dependencyPaths: dependencyPaths(['/repo/src/server.ts']),
    });

    coordinator.invalidateParticipant('client', '/repo/src/client.ts');
    coordinator.beginParticipant('client', 1);
    await coordinator.contribute({
      participant: 'client',
      generation: 1,
      assetsMap: asset('client/new.js', 'client-new'),
      buildStats: stats,
      dependencyPaths: dependencyPaths(['/repo/src/client.ts']),
    });

    expect(zephyrEngine.upload_assets).toHaveBeenCalledTimes(1);
  });

  it('rejects stale compiler generations instead of mixing watch output', async () => {
    const zephyrEngine = engine();
    const coordinator = new XPackBuildCoordinator(zephyrEngine, [
      { name: 'client' },
      { name: 'server' },
    ]);

    coordinator.beginParticipant('client', 0);
    coordinator.beginParticipant('server', 0);
    await coordinator.contribute({
      participant: 'client',
      generation: 0,
      assetsMap: asset('client/old.js', 'client-old'),
      buildStats: stats,
    });
    coordinator.beginParticipant('client', 1);
    await coordinator.contribute({
      participant: 'client',
      generation: 1,
      assetsMap: asset('client/new.js', 'client-new'),
      buildStats: stats,
    });

    await expect(
      coordinator.contribute({
        participant: 'server',
        generation: 0,
        assetsMap: asset('server/old.js', 'server-old'),
        buildStats: stats,
      })
    ).rejects.toThrow(/stale/i);
    expect(zephyrEngine.upload_assets).not.toHaveBeenCalled();
  });

  it('derives client/server roles and output-relative prefixes', () => {
    const zephyrEngine = engine();
    const { compilers } = coordinateXPackCompilers(zephyrEngine, [
      { name: 'web', target: 'web', output: { path: '/repo/dist/client' } },
      { name: 'node', target: 'node', output: { path: '/repo/dist/server' } },
    ]);

    expect(compilers).toEqual([
      { participant: 'web', role: 'client', assetPrefix: 'client' },
      { participant: 'node', role: 'server', assetPrefix: 'server' },
    ]);
  });

  it('infers SSR and the server entrypoint when a node compiler participates', async () => {
    const zephyrEngine = engine();
    const { coordinator } = coordinateXPackCompilers(zephyrEngine, [
      { name: 'web', target: 'web', output: { path: '/repo/dist/client' } },
      { name: 'node', target: 'node', output: { path: '/repo/dist/server' } },
    ]);

    await coordinator.contribute({
      participant: 'web',
      assetsMap: asset('client/main.js', 'client-entry'),
      buildStats: stats,
    });
    await coordinator.contribute({
      participant: 'node',
      assetsMap: asset('server/index.js', 'server-entry'),
      buildStats: stats,
    });

    expect(zephyrEngine.upload_assets).toHaveBeenCalledWith(
      expect.objectContaining({
        snapshotType: 'ssr',
        entrypoint: 'server/index.js',
      })
    );
  });

  it('matches only supported server targets', () => {
    const zephyrEngine = engine();
    const { compilers } = coordinateXPackCompilers(zephyrEngine, [
      { name: 'node-version', target: 'node22.12' },
      { name: 'async-node', target: 'async-node' },
      { name: 'electron', target: 'electron-main' },
      { name: 'browser', target: 'web-electron-main' },
    ]);

    expect(compilers.map(({ role }) => role)).toEqual([
      'server',
      'server',
      'server',
      'client',
    ]);
  });
});
