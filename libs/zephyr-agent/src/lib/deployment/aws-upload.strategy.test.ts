import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { ZeBuildAsset, ZeBuildAssetsMap } from 'zephyr-edge-contract';

const mocks = rs.hoisted(() => ({
  getApplicationConfiguration: rs.fn(),
  makeRequest: rs.fn(),
  updateHashList: rs.fn(),
  zeUploadSnapshot: rs.fn(),
  fallbackUploadAssets: rs.fn(),
  uploadBuildStatsAndEnableEnvs: rs.fn(),
}));

rs.mock('../edge-requests/get-application-configuration', () => ({
  getApplicationConfiguration: mocks.getApplicationConfiguration,
}));
rs.mock('../http/http-request', () => ({ makeRequest: mocks.makeRequest }));
rs.mock('../logging', () => ({
  ze_log: { snapshot: rs.fn(), upload: rs.fn(), error: rs.fn() },
}));
rs.mock('../logging/ze-log-event', () => ({ logFn: rs.fn() }));
rs.mock('../edge-hash-list/distributed-hash-control', () => ({
  update_hash_list: mocks.updateHashList,
}));
rs.mock('../edge-actions', () => ({ zeUploadSnapshot: mocks.zeUploadSnapshot }));
rs.mock('./upload-base', () => ({
  uploadAssets: mocks.fallbackUploadAssets,
  uploadBuildStatsAndEnableEnvs: mocks.uploadBuildStatsAndEnableEnvs,
}));

import { awsUploadStrategy } from './aws-upload.strategy';
import { createHttpResponseError } from '../http/http-failure';

function createAssets(count: number): {
  assetsMap: ZeBuildAssetsMap;
  missingAssets: ZeBuildAsset[];
} {
  const missingAssets = Array.from({ length: count }, (_, index) => {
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
    missingAssets,
    assetsMap: Object.fromEntries(missingAssets.map((asset) => [asset.hash, asset])),
  };
}

describe('awsUploadStrategy', () => {
  const appConfig = {
    application_uid: 'app-id',
    EDGE_URL: 'https://edge.example',
    jwt: 'write-token',
  };

  beforeEach(() => {
    rs.clearAllMocks();
    mocks.getApplicationConfiguration.mockResolvedValue(appConfig);
    mocks.zeUploadSnapshot.mockResolvedValue('https://edge.example/version');
    mocks.uploadBuildStatsAndEnableEnvs.mockResolvedValue(undefined);
    mocks.updateHashList.mockResolvedValue(undefined);
  });

  it('tracks signing skips and bucket 413s separately and caches only stored files', async () => {
    const assets = createAssets(3);
    assets.missingAssets[0].size = 30_000_000;
    const logger = rs.fn();
    mocks.makeRequest.mockImplementation(async (url, opts) => {
      if (opts.method === 'PUT') {
        return [
          false,
          createHttpResponseError({
            method: 'PUT',
            url: 'https://bucket.example',
            status: 413,
            content: 'large',
          }),
        ];
      }
      if (url instanceof URL) return [true, null, {}];
      if (url.query.hash === 'hash-0')
        return [
          true,
          null,
          {
            message: 'skipped',
            outcome: 'skipped_too_large',
            size_bytes: 30_000_000,
            limit_bytes: 20_971_520,
          },
        ];
      if (url.query.hash === 'hash-1')
        return [
          true,
          null,
          { url: 'https://bucket.example', contentType: 'application/octet-stream' },
        ];
      return [true, null, { message: 'Already stored' }];
    });
    await awsUploadStrategy(
      {
        application_uid: 'app-id',
        application_configuration: Promise.resolve(appConfig),
        logger: Promise.resolve(logger),
      } as never,
      { snapshot: {} as never, getDashData: rs.fn(), assets }
    );
    expect(mocks.updateHashList).toHaveBeenCalledWith('app-id', ['hash-2']);
    expect(mocks.zeUploadSnapshot).toHaveBeenCalledTimes(1);
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        data: expect.objectContaining({
          provider: 'aws',
          limit_bytes: 20_971_520,
          file_name: 'assets/0.js',
        }),
      })
    );
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        data: expect.objectContaining({ http_status: 413, file_name: 'assets/1.js' }),
      })
    );
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'info',
        data: expect.objectContaining({ assets_skipped_too_large: 2 }),
      })
    );
  });

  it('still fails when a 413 rejects the signing request itself', async () => {
    mocks.makeRequest.mockResolvedValueOnce([true, null, {}]).mockResolvedValueOnce([
      false,
      createHttpResponseError({
        method: 'POST',
        url: 'https://edge.example/upload',
        status: 413,
        content: 'rejected',
      }),
    ]);
    await expect(
      awsUploadStrategy(
        {
          application_uid: 'app-id',
          application_configuration: Promise.resolve(appConfig),
          logger: Promise.resolve(rs.fn()),
        } as never,
        { snapshot: {} as never, getDashData: rs.fn(), assets: createAssets(1) }
      )
    ).rejects.toThrow();
    expect(mocks.updateHashList).not.toHaveBeenCalled();
    expect(mocks.zeUploadSnapshot).not.toHaveBeenCalled();
  });

  it('sends bytes only to the presigned PUT and bounds parallel uploads', async () => {
    const assets = createAssets(8);
    const presignedSignature = 'runtime-presigned-signature';
    let activeUploads = 0;
    let maximumActiveUploads = 0;

    mocks.makeRequest.mockImplementation(async (url, options) => {
      if (options?.method === 'PUT') {
        activeUploads += 1;
        maximumActiveUploads = Math.max(maximumActiveUploads, activeUploads);
        await new Promise((resolve) => setTimeout(resolve, 5));
        activeUploads -= 1;
        return [true, null, undefined];
      }

      if (!(url instanceof URL) && url.query?.type === 'uploadUrl') {
        return [
          true,
          null,
          {
            url:
              `https://uploads.example/${url.query.hash}` +
              `?X-Amz-Signature=${presignedSignature}`,
            contentType: 'application/octet-stream',
          },
        ];
      }

      return [true, null, undefined];
    });

    const logger = rs.fn();
    await awsUploadStrategy(
      {
        application_uid: 'app-id',
        application_configuration: Promise.resolve(appConfig),
        logger: Promise.resolve(logger),
      } as never,
      {
        snapshot: {} as never,
        getDashData: rs.fn(),
        assets,
      }
    );

    const presignCalls = mocks.makeRequest.mock.calls.filter(
      ([url]) => !(url instanceof URL) && url.query?.type === 'uploadUrl'
    );
    const putCalls = mocks.makeRequest.mock.calls.filter(
      ([, options]) => options?.method === 'PUT'
    );

    expect(presignCalls).toHaveLength(assets.missingAssets.length);
    expect(presignCalls.every((call) => call[2] === undefined)).toBe(true);
    expect(putCalls.every(([url]) => String(url).includes(presignedSignature))).toBe(
      true
    );
    expect(putCalls.map((call) => call[2])).toEqual(
      assets.missingAssets.map((asset) => asset.buffer)
    );
    expect(maximumActiveUploads).toBe(6);
  });
});
