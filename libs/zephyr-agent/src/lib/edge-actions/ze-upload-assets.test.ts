import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { ZeBuildAsset, ZeBuildAssetsMap } from 'zephyr-edge-contract';

const mocks = rs.hoisted(() => ({
  getApplicationHashList: rs.fn(),
  uploadFile: rs.fn(),
}));

rs.mock('../edge-requests/get-application-hash-list', () => ({
  getApplicationHashList: mocks.getApplicationHashList,
}));
rs.mock('../http/upload-file', () => ({ uploadFile: mocks.uploadFile }));
rs.mock('../logging', () => ({ ze_log: { upload: rs.fn() } }));

import { ZeErrors, ZephyrError } from '../errors';
import { zeUploadAssets } from './ze-upload-assets';

function createAssets(count: number): {
  assetsMap: ZeBuildAssetsMap;
  assets: ZeBuildAsset[];
} {
  const assets = Array.from({ length: count }, (_, index) => {
    const buffer = Buffer.from(`asset-${index}`);
    return {
      path: `assets/${index}.js`,
      extname: '.js',
      hash: `hash-${index}`,
      size: buffer.length,
      buffer,
    };
  });
  return {
    assets,
    assetsMap: Object.fromEntries(assets.map((asset) => [asset.hash, asset])),
  };
}

function createEngine(environmentCount: number, logger = rs.fn()) {
  return {
    application_uid: 'app-id',
    logger: Promise.resolve(logger),
    application_configuration: Promise.resolve({
      application_uid: 'app-id',
      EDGE_URL: 'https://primary.edge.example',
      PLATFORM: 'cloudflare',
      jwt: 'write-token',
      ENVIRONMENTS: Object.fromEntries(
        Array.from({ length: environmentCount }, (_, index) => [
          `environment-${index}`,
          { type: 'fastly', edgeUrl: `https://environment-${index}.edge.example` },
        ])
      ),
    }),
  } as never;
}

describe('zeUploadAssets environment fanout', () => {
  beforeEach(() => {
    rs.clearAllMocks();
  });

  it('warns for a skipped bundle and counts only successful uploads', async () => {
    const { assets, assetsMap } = createAssets(2);
    assets[0].path = 'vendor.chunk.bundle';
    const logger = rs.fn();
    mocks.uploadFile.mockResolvedValueOnce({
      outcome: 'skipped_too_large',
      size_bytes: 78000000,
      limit_bytes: 26214400,
    });

    const skipped = await zeUploadAssets(createEngine(0, logger), {
      missingAssets: assets,
      assetsMap,
    });

    expect(skipped).toEqual(new Set(['hash-0']));
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        data: expect.objectContaining({
          file_name: 'vendor.chunk.bundle',
          provider: 'cloudflare',
          target: 'primary',
          size_bytes: 78000000,
          limit_bytes: 26214400,
          outcome: 'skipped_too_large',
          hash: 'hash-0',
        }),
        message: expect.stringMatching(
          /vendor.chunk.bundle.*78000000.*26214400.*may fail to load/
        ),
      })
    );
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'snapshot:assets:upload:done',
        data: expect.objectContaining({
          assets_uploaded: 1,
          assets_skipped_too_large: 1,
          bytes: assets[1].size,
          largest_assets: [{ path: assets[1].path, bytes: assets[1].size }],
        }),
      })
    );
  });

  it('warns for a source map skipped only on a secondary edge without losing the primary hash', async () => {
    const { assets, assetsMap } = createAssets(1);
    assets[0].path = 'app.bundle.map';
    const logger = rs.fn();
    mocks.getApplicationHashList.mockResolvedValue({ hashes: [] });
    mocks.uploadFile.mockResolvedValueOnce({
      outcome: 'skipped_too_large',
      size_bytes: 12,
      limit_bytes: 10,
    });
    const skipped = await zeUploadAssets(createEngine(1, logger), {
      missingAssets: assets,
      assetsMap,
    });
    expect(skipped.size).toBe(0);
    expect(mocks.uploadFile).toHaveBeenCalledTimes(2);
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        message: expect.stringMatching(
          /app.bundle.map.*environment-0.*12.*10.*debugging/
        ),
        data: expect.objectContaining({
          provider: 'fastly',
          environment: 'environment-0',
        }),
      })
    );
  });

  it('includes a bucket refusal in the summary even with no regular assets left', async () => {
    const { assetsMap } = createAssets(1);
    const logger = rs.fn();
    const skipped = await zeUploadAssets(createEngine(0, logger), {
      missingAssets: [],
      assetsMap,
      skippedHashes: new Set(['hash-0']),
    });
    expect(skipped.has('hash-0')).toBe(true);
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          outcome: 'skipped',
          assets_skipped_too_large: 1,
          assets_uploaded: 0,
          bytes: 0,
        }),
      })
    );
  });

  it('bounds concurrent environment hash-list requests', async () => {
    let activeRequests = 0;
    let maximumActiveRequests = 0;
    mocks.getApplicationHashList.mockImplementation(async () => {
      activeRequests += 1;
      maximumActiveRequests = Math.max(maximumActiveRequests, activeRequests);
      await new Promise((resolve) => setTimeout(resolve, 5));
      activeRequests -= 1;
      return { hashes: [] };
    });

    await zeUploadAssets(createEngine(7), { missingAssets: [], assetsMap: {} });

    expect(mocks.getApplicationHashList).toHaveBeenCalledTimes(7);
    expect(maximumActiveRequests).toBe(3);
  });

  it('bounds missing-asset uploads within each environment', async () => {
    const { assetsMap } = createAssets(8);
    let activeUploads = 0;
    let maximumActiveUploads = 0;
    mocks.getApplicationHashList.mockResolvedValue({ hashes: [] });
    mocks.uploadFile.mockImplementation(async () => {
      activeUploads += 1;
      maximumActiveUploads = Math.max(maximumActiveUploads, activeUploads);
      await new Promise((resolve) => setTimeout(resolve, 5));
      activeUploads -= 1;
    });

    await zeUploadAssets(createEngine(1), { missingAssets: [], assetsMap });

    expect(mocks.uploadFile).toHaveBeenCalledTimes(8);
    expect(maximumActiveUploads).toBe(6);
  });

  it.each([
    {
      name: 'the primary edge',
      environments: 0,
      fields: { target: 'primary' },
    },
    {
      name: 'environment "environment-0"',
      environments: 1,
      fields: { target: 'environment', environment: 'environment-0' },
    },
  ])(
    'logs the asset, cause and destination of a failed upload to $name before the build fails',
    async ({ name, environments, fields }) => {
      const { assets, assetsMap } = createAssets(1);
      const logger = rs.fn();
      const data = { path: 'assets/0.js', hash: 'hash-0', status: 500, attempts: 4 };
      const failure = new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
        type: 'file "assets/0.js"',
        data,
      });
      mocks.getApplicationHashList.mockResolvedValue({ hashes: [] });
      mocks.uploadFile.mockRejectedValue(failure);

      await expect(
        zeUploadAssets(createEngine(environments, logger), {
          missingAssets: assets,
          assetsMap,
        })
      ).rejects.toBe(failure);

      expect(logger).toHaveBeenCalledWith({
        level: 'info',
        action: 'snapshot:assets:upload:failed',
        data: { ...data, ...fields },
        message: `Upload to ${name} failed: ${failure.message}`,
      });
    }
  );
});
