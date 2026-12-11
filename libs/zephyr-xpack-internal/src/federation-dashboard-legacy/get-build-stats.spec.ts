import { describe, expect, it } from '@rstest/core';
import {
  getBuildStats,
  getModuleFederationBuildMetadata,
  getModuleFederationConfigs,
} from './get-build-stats';
import { resolveFederationGraphConfiguration } from './utils/federation-dashboard-plugin/FederationDashboardPlugin';

describe('getModuleFederationBuildMetadata', () => {
  it('publishes every web container through the legacy graph without selecting the first', async () => {
    const engine = {
      application_uid: 'shell.project.org',
      applicationProperties: {
        org: 'org',
        project: 'project',
        name: 'shell',
        version: '1.0.0',
      },
      gitProperties: {
        git: {
          name: 'Developer',
          email: 'developer@example.test',
          branch: 'main',
          commit: 'abc123',
        },
      },
      env: { isCI: false, target: 'web' },
      snapshotId: Promise.resolve('snapshot-1'),
      build_id: Promise.resolve('build-1'),
      federated_dependencies: null,
      zephyr_dependencies: {},
    };
    const stats = {
      compilation: {
        name: 'web',
        options: { context: undefined },
        chunks: new Set(),
        namedChunks: new Map(),
      },
    };

    const result = await getBuildStats({
      stats: stats as never,
      stats_json: { modules: [], chunks: [], hash: 'hash', publicPath: '/' } as never,
      pluginOptions: {
        zephyr_engine: engine as never,
        mfConfig: [
          {
            apply() {},
            _options: {
              name: 'checkout',
              filename: 'checkout/remoteEntry.js',
              library: { type: 'module' },
            },
          },
          {
            apply() {},
            _options: {
              name: 'cart',
              filename: 'cart/remoteEntry.js',
              library: { type: 'module' },
            },
          },
        ],
      },
      EDGE_URL: 'https://edge.example.test',
      DELIMITER: '-',
    });

    expect(result.build_target).toBe('web');
    expect(result.project).toBe('shell');
    expect(result.remote).toBeUndefined();
    expect(result.federation).toEqual([
      expect.objectContaining({ name: 'checkout', remote: 'checkout/remoteEntry.js' }),
      expect.objectContaining({ name: 'cart', remote: 'cart/remoteEntry.js' }),
    ]);
  });

  it('labels webpack and rspack build stats with the engine Build Env', async () => {
    const buildStats = async (environment: string | undefined) => {
      const engine = {
        application_uid: 'web.project.org',
        applicationProperties: {
          org: 'org',
          project: 'project',
          name: 'web',
          version: '1.0.0',
        },
        gitProperties: {
          git: {
            name: 'Dev',
            email: 'dev@example.test',
            branch: 'main',
            commit: 'abc123',
          },
        },
        env: { isCI: false, target: 'web', env: environment },
        snapshotId: Promise.resolve('snapshot-1'),
        build_id: Promise.resolve('build-1'),
        federated_dependencies: null,
        zephyr_dependencies: {},
      };
      const stats = {
        compilation: { name: 'web', options: { context: undefined }, chunks: new Set() },
      };

      return getBuildStats({
        stats: stats as never,
        stats_json: { modules: [], chunks: [], hash: 'hash', publicPath: '/' } as never,
        pluginOptions: { zephyr_engine: engine as never, mfConfig: undefined },
        EDGE_URL: 'https://edge.example.test',
      });
    };

    const labeled = await buildStats('production-web');
    expect(labeled.environment).toBe('production-web');
    expect(labeled.context).toMatchObject({ env: 'production-web' });

    // Without a resolved Build Env the legacy graph keeps its 'development' default.
    const unlabeled = await buildStats(undefined);
    expect(unlabeled.environment).toBe('development');
    expect(unlabeled.context).toMatchObject({ env: undefined });
  });

  it('keeps every container in multi-config graph processing without selecting the first', () => {
    const graph = resolveFederationGraphConfiguration(
      [
        {
          apply() {},
          _options: {
            name: 'checkout',
            filename: 'checkout/remoteEntry.js',
            remotes: { shell: 'shell@https://example.test/shell.mjs' },
          },
        },
        {
          apply() {},
          options: {
            config: {
              name: 'cart',
              filename: 'cart/remoteEntry.js',
              remotes: [
                'shell@https://example.test/shell.mjs',
                'runtime@https://example.test/runtime.mjs',
              ],
            },
          },
        },
      ],
      { name: 'stale-single-container' },
      'shell'
    );

    expect(graph.configurations).toEqual([
      expect.objectContaining({ name: 'checkout' }),
      expect.objectContaining({ name: 'cart' }),
    ]);
    expect(graph.graphConfiguration).toEqual({ name: 'shell' });
    expect(graph.remoteNames).toEqual([
      'shell',
      'shell@https://example.test/shell.mjs',
      'runtime@https://example.test/runtime.mjs',
    ]);
  });

  it('publishes manifest, ESM library, exposes, and shared metadata', () => {
    const exposes = {
      './checkout': './src/checkout.ts',
      './cart': './src/cart.ts',
    };
    const shared = {
      '@acme/design-system': { singleton: true, requiredVersion: '^1.0.0' },
    };

    const metadata = getModuleFederationBuildMetadata({
      apply() {},
      _options: {
        name: 'planetscale',
        filename: 'remoteEntry.js',
        library: { type: 'module' },
        manifest: { filePath: 'federation', fileName: 'shell' },
        exposes,
        shared,
      },
    });

    expect(metadata).toEqual([
      {
        name: 'planetscale',
        remote: 'remoteEntry.js',
        mf_manifest: 'federation/shell.json',
        library_type: 'module',
        exposes,
        shared,
      },
    ]);
  });

  it('publishes every independent federation config instead of selecting the first', () => {
    const metadata = getModuleFederationBuildMetadata([
      {
        name: 'CheckoutContainer',
        apply() {},
        _options: {
          name: 'checkout',
          filename: 'checkout/remoteEntry.js',
          library: { type: 'module' },
          manifest: { filePath: 'checkout', fileName: 'mf-manifest' },
          exposes: { './ui/checkout': './src/checkout.ts' },
        },
      },
      {
        name: 'CartContainer',
        apply() {},
        _options: {
          name: 'cart',
          filename: 'cart/remoteEntry.js',
          library: { type: 'module' },
          manifest: { filePath: 'cart', fileName: 'mf-manifest' },
          exposes: { './background': './src/background.ts' },
        },
      },
    ]);

    expect(metadata).toEqual([
      expect.objectContaining({
        name: 'checkout',
        remote: 'checkout/remoteEntry.js',
        mf_manifest: 'checkout/mf-manifest.json',
      }),
      expect.objectContaining({
        name: 'cart',
        remote: 'cart/remoteEntry.js',
        mf_manifest: 'cart/mf-manifest.json',
      }),
    ]);
  });

  it('copies every serializable config for the snapshot contract', () => {
    const plugin = {
      apply() {},
      _options: {
        name: 'checkout',
        filename: 'checkout/remoteEntry.js',
        library: { type: 'module' },
        dts: { generateTypes: false },
      },
    };

    const configs = getModuleFederationConfigs([plugin]);

    expect(configs).toEqual([
      {
        name: 'checkout',
        filename: 'checkout/remoteEntry.js',
        library: { type: 'module' },
        dts: { generateTypes: false },
      },
    ]);
    expect(configs[0]).not.toBe(plugin._options);
  });

  it('deduplicates exact repeated configs but rejects conflicting identities', () => {
    const checkout = {
      apply() {},
      _options: {
        name: 'checkout',
        filename: 'checkout/remoteEntry.js',
      },
    };

    expect(getModuleFederationConfigs([checkout, { ...checkout, apply() {} }])).toEqual([
      checkout._options,
    ]);

    expect(() =>
      getModuleFederationBuildMetadata([
        checkout,
        {
          apply() {},
          _options: {
            name: 'checkout',
            filename: 'cart/remoteEntry.js',
          },
        },
      ])
    ).toThrow('Conflicting Module Federation metadata for name:checkout.');
  });

  it('preserves an explicitly disabled manifest', () => {
    expect(
      getModuleFederationBuildMetadata({
        apply() {},
        _options: {
          name: 'legacy-only',
          manifest: false,
        },
      })
    ).toEqual([
      expect.objectContaining({
        mf_manifest: undefined,
        library_type: 'var',
      }),
    ]);
  });

  it('uses the default manifest only for an enhanced MF plugin', () => {
    expect(
      getModuleFederationBuildMetadata({
        name: 'RspackModuleFederationPlugin',
        apply() {},
        _options: { name: 'enhanced' },
      })
    ).toEqual([expect.objectContaining({ mf_manifest: 'mf-manifest.json' })]);

    expect(
      getModuleFederationBuildMetadata({
        apply() {},
        _options: { name: 'legacy' },
      })
    ).toEqual([expect.objectContaining({ mf_manifest: undefined })]);
  });
});
