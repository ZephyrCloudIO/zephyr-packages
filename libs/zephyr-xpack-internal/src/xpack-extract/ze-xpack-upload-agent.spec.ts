import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { Mock } from '@rstest/core';

import { xpack_zephyr_agent } from './ze-xpack-upload-agent';
import { buildWebpackAssetMap } from './build-webpack-assets-map';
import {
  getBuildStats,
  getModuleFederationConfigs,
} from '../federation-dashboard-legacy/get-build-stats';
import { emitDeploymentDone } from '../lifecycle-events/index';
import { handleGlobalError, ze_log } from 'zephyr-agent';

rs.mock('./build-webpack-assets-map', () => ({
  buildWebpackAssetMap: rs.fn(),
}));

rs.mock('../federation-dashboard-legacy/get-build-stats', () => ({
  getBuildStats: rs.fn(),
  getModuleFederationConfigs: rs.fn(),
}));

rs.mock('../lifecycle-events/index', () => ({
  emitDeploymentDone: rs.fn(),
}));

rs.mock('zephyr-agent', () => ({
  handleGlobalError: rs.fn(),
  zeBuildAssets: rs.fn(({ filepath, content }) => ({
    path: filepath,
    hash: `rehash:${filepath}`,
    extname: '.js',
    size: Buffer.byteLength(content),
    buffer: content,
  })),
  ze_log: {
    init: rs.fn(),
    upload: rs.fn(),
  },
}));

describe('xpack_zephyr_agent', () => {
  beforeEach(() => {
    rs.clearAllMocks();
    (getModuleFederationConfigs as Mock).mockReturnValue([]);
  });

  it('preserves the legacy single config alongside the multi-config snapshot contract', async () => {
    const mfConfig = {
      name: 'checkout',
      filename: 'checkout/remoteEntry.js',
      library: { type: 'module' },
    };
    const uploadAssets = rs.fn().mockResolvedValue(undefined);
    (buildWebpackAssetMap as Mock).mockResolvedValue({});
    (getBuildStats as Mock).mockResolvedValue({});
    (getModuleFederationConfigs as Mock).mockReturnValue([mfConfig]);

    await xpack_zephyr_agent({
      stats: {},
      stats_json: {},
      assets: {},
      pluginOptions: {
        zephyr_engine: {
          application_configuration: Promise.resolve({
            EDGE_URL: 'edge',
            PLATFORM: 'web',
            DELIMITER: '.',
          }),
          upload_assets: uploadAssets,
          build_finished: rs.fn().mockResolvedValue(undefined),
        },
      },
    } as never);

    expect(uploadAssets).toHaveBeenCalledWith(
      expect.objectContaining({
        mfConfig,
        mfConfigs: [mfConfig],
      })
    );
  });

  it.each(['web', 'ios', 'android'] as const)(
    'keeps the %s index.html waiter, base href and asset prefix on direct uploads',
    async (target) => {
      const assetsMap = {
        original: {
          path: 'app.js',
          hash: 'original',
          extname: '.js',
          size: 1,
          buffer: 'x',
        },
      };
      const uploadAssets = rs.fn().mockResolvedValue(undefined);
      const buildProperties = { output: './dist', baseHref: '/docs/' };
      (buildWebpackAssetMap as Mock).mockResolvedValue(assetsMap);
      (getBuildStats as Mock).mockResolvedValue({});

      await xpack_zephyr_agent({
        stats: {},
        stats_json: {},
        assets: {},
        pluginOptions: {
          zephyr_engine: {
            env: { target },
            buildProperties,
            application_configuration: Promise.resolve({
              EDGE_URL: 'edge',
              PLATFORM: 'web',
              DELIMITER: '.',
            }),
            upload_assets: uploadAssets,
            build_finished: rs.fn().mockResolvedValue(undefined),
          },
          assetPrefix: 'client',
          wait_for_index_html: true,
        },
      } as never);

      expect(buildWebpackAssetMap).toHaveBeenCalledWith(
        {},
        { wait_for_index_html: true }
      );
      expect(buildProperties.baseHref).toBe('/docs/');
      expect(uploadAssets).toHaveBeenCalledWith(
        expect.objectContaining({
          assetsMap: {
            'rehash:client/app.js': expect.objectContaining({ path: 'client/app.js' }),
          },
        })
      );
    }
  );

  it('delegates failures to handleGlobalError', async () => {
    const error = new Error('upload failed');
    const buildFailed = rs.fn();
    (buildWebpackAssetMap as Mock).mockRejectedValue(error);

    await xpack_zephyr_agent({
      stats: {},
      stats_json: {},
      assets: {},
      pluginOptions: {
        zephyr_engine: { build_failed: buildFailed },
      },
    } as never);

    expect(buildFailed).toHaveBeenCalledTimes(1);
    expect(handleGlobalError).toHaveBeenCalledWith(error, { failBuild: undefined });
    expect(emitDeploymentDone).toHaveBeenCalled();
    expect(ze_log.upload).toHaveBeenCalled();
    expect(getBuildStats).not.toHaveBeenCalled();
  });

  it('passes the failBuild option to handleGlobalError', async () => {
    const error = new Error('upload failed');
    (buildWebpackAssetMap as Mock).mockRejectedValue(error);

    await xpack_zephyr_agent({
      stats: {},
      stats_json: {},
      assets: {},
      pluginOptions: {
        zephyr_engine: { build_failed: rs.fn() },
        failBuild: true,
      },
    } as never);

    expect(handleGlobalError).toHaveBeenCalledWith(error, { failBuild: true });
  });

  it('rethrows when handleGlobalError throws', async () => {
    const error = new Error('upload failed');
    const buildFailed = rs.fn();
    (buildWebpackAssetMap as Mock).mockRejectedValue(error);
    (handleGlobalError as Mock).mockImplementation(() => {
      throw error;
    });

    await expect(
      xpack_zephyr_agent({
        stats: {},
        stats_json: {},
        assets: {},
        pluginOptions: {
          zephyr_engine: { build_failed: buildFailed },
        },
      } as never)
    ).rejects.toThrow('upload failed');

    expect(buildFailed).toHaveBeenCalledTimes(1);
    expect(emitDeploymentDone).toHaveBeenCalled();
    expect(ze_log.upload).toHaveBeenCalled();
  });

  describe('coordinated publication failures', () => {
    const error = new Error('coordinated upload failed');

    beforeEach(() => {
      (handleGlobalError as Mock).mockReset();
    });

    async function runFailingCoordinatedUpload() {
      const contribute = rs.fn().mockRejectedValue(error);
      const prepareParticipant = rs.fn().mockResolvedValue(undefined);
      const failParticipant = rs.fn();
      (buildWebpackAssetMap as Mock).mockResolvedValue({
        original: {
          path: 'app.js',
          hash: 'original',
          extname: '.js',
          size: 1,
          buffer: 'x',
        },
      });
      (getBuildStats as Mock).mockResolvedValue({});

      const run = xpack_zephyr_agent({
        stats: {},
        stats_json: {},
        assets: {},
        pluginOptions: {
          zephyr_engine: {
            application_configuration: Promise.resolve({
              EDGE_URL: 'edge',
              PLATFORM: 'web',
              DELIMITER: '.',
            }),
          },
          coordinator: { contribute, prepareParticipant, failParticipant },
          participant: 'client',
          generation: 3,
          assetPrefix: 'client',
        },
      } as never);

      return { run, contribute, prepareParticipant, failParticipant };
    }

    it('rehashes prefixed assets and delegates the failure to handleGlobalError', async () => {
      const { run, contribute, prepareParticipant, failParticipant } =
        await runFailingCoordinatedUpload();

      await expect(run).resolves.toBeUndefined();

      expect(contribute).toHaveBeenCalledWith(
        expect.objectContaining({
          participant: 'client',
          generation: 3,
          assetsMap: {
            'rehash:client/app.js': expect.objectContaining({
              path: 'client/app.js',
            }),
          },
        })
      );
      expect(prepareParticipant).toHaveBeenCalledWith('client', 3);
      expect(failParticipant).toHaveBeenCalledWith('client', error);
      expect(handleGlobalError).toHaveBeenCalledWith(error, { failBuild: undefined });
      expect(emitDeploymentDone).toHaveBeenCalled();
    });

    it('rethrows when handleGlobalError throws, as with ZE_FAIL_BUILD=true', async () => {
      (handleGlobalError as Mock).mockImplementation(() => {
        throw error;
      });
      const { run, failParticipant } = await runFailingCoordinatedUpload();

      await expect(run).rejects.toThrow('coordinated upload failed');

      expect(failParticipant).toHaveBeenCalledWith('client', error);
      expect(emitDeploymentDone).not.toHaveBeenCalled();
    });
  });

  it('prepares a watch generation before deriving versioned build stats', async () => {
    const zephyrEngine = {
      build_id: null as Promise<string> | null,
      snapshotId: null as Promise<string> | null,
      application_configuration: Promise.resolve({
        EDGE_URL: 'edge',
        PLATFORM: 'web',
        DELIMITER: '.',
      }),
    };
    const prepareParticipant = rs.fn(async () => {
      zephyrEngine.build_id = Promise.resolve('build-2');
      zephyrEngine.snapshotId = Promise.resolve('snapshot-2');
    });
    const contribute = rs.fn().mockResolvedValue(true);
    (buildWebpackAssetMap as Mock).mockResolvedValue({});
    (getBuildStats as Mock).mockImplementation(async ({ pluginOptions }) => {
      expect(await pluginOptions.zephyr_engine.build_id).toBe('build-2');
      expect(await pluginOptions.zephyr_engine.snapshotId).toBe('snapshot-2');
      return {};
    });

    await xpack_zephyr_agent({
      stats: {},
      stats_json: {},
      assets: {},
      pluginOptions: {
        zephyr_engine: zephyrEngine,
        coordinator: { contribute, prepareParticipant },
        participant: 'client',
        generation: 1,
      },
    } as never);

    expect(prepareParticipant).toHaveBeenCalledWith('client', 1);
    expect(getBuildStats).toHaveBeenCalledTimes(1);
    expect(contribute).toHaveBeenCalledTimes(1);
  });
});
