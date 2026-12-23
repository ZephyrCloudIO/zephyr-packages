import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { Snapshot, ZeBuildAsset } from 'zephyr-edge-contract';
import { zeBuildAssets } from '../transformers/ze-build-assets';
import { awsUploadStrategy } from './aws-upload.strategy';
import { commonUploadStrategy } from './common-upload.strategy';

const mocks = rs.hoisted(() => ({
  fetch: rs.fn(),
  config: rs.fn(),
  cache: rs.fn(),
  publish: rs.fn(),
}));

rs.mock('../http/fetch-with-retries', () => ({ fetchWithRetries: mocks.fetch }));
rs.mock('../edge-requests/get-application-configuration', () => ({
  getApplicationConfiguration: mocks.config,
}));
rs.mock('../edge-hash-list/distributed-hash-control', () => ({
  update_hash_list: mocks.cache,
}));
rs.mock('../edge-actions/ze-upload-build-stats', () => ({
  zeUploadBuildStats: mocks.publish,
}));

function reply(status: number, data: unknown) {
  return new Response(JSON.stringify(data), { status });
}

const version = 'https://primary.example/version';
const primary = 'https://primary.example';
const secondary = 'https://secondary.example';
const bundle = zeBuildAssets({ filepath: 'app.js', content: 'bundle' });
const css = zeBuildAssets({ filepath: 'app.css', content: 'styles' });

function deployment(platform: string, files: ZeBuildAsset[], environment?: string) {
  const logger = rs.fn();
  const config = {
    EDGE_URL: primary,
    PLATFORM: platform,
    jwt: 'test-jwt',
    ENVIRONMENTS: environment && {
      mirror: { type: platform, edgeUrl: primary + '/' },
      zebra: { type: environment, edgeUrl: secondary + '/' },
      alpha: { type: environment, edgeUrl: secondary },
    },
  };
  mocks.config.mockResolvedValue(config);
  mocks.publish.mockResolvedValue({
    targets: [],
    pending: { entries: [], unreadable: 0 },
  });
  const skippedFiles: unknown[] = [];
  const engine = {
    skipped_files: skippedFiles,
    application_uid: 'app',
    env: { isCI: true },
    application_configuration: Promise.resolve(config),
    logger: Promise.resolve(logger),
  } as never;
  const snapshot = {
    assets: Object.fromEntries(
      files.map(({ path, hash, size, extname }) => [path, { path, hash, size, extname }])
    ),
  } as Snapshot;
  const strategy = platform === 'aws' ? awsUploadStrategy : commonUploadStrategy;
  return {
    logger,
    skippedFiles,
    deploy: () =>
      strategy(engine, {
        snapshot,
        assets: {
          assetsMap: Object.fromEntries(files.map((asset) => [asset.hash, asset])),
          missingAssets: files,
        },
        getDashData: () => ({ edge: {} }) as never,
      }),
  };
}

describe('oversized uploads across deployment targets', () => {
  beforeEach(() => {
    rs.clearAllMocks();
  });

  it.each(['aws', 'cloudflare'])(
    'warns once per distinct edge for a %s primary and continues publication',
    async (platform) => {
      const { logger, deploy, skippedFiles } = deployment(
        platform,
        [bundle, css],
        'fastly'
      );
      mocks.fetch.mockImplementation(async (url: URL) => {
        if (url.pathname === '/__get_application_hash_list__')
          return reply(200, { hashes: [css.hash] });
        const type = url.searchParams.get('type');
        if (type === 'bucket') return reply(200, {});
        if (type === 'snapshot') return reply(200, { urls: { version } });
        if (url.origin === secondary) return new Response('too large', { status: 413 });
        if (url.searchParams.get('hash') === bundle.hash) {
          return reply(202, {
            outcome: 'skipped_too_large',
            message: 'Skipped',
            size_bytes: bundle.size,
            limit_bytes: 5,
          });
        }
        return reply(202, { message: 'Skipping upload for existing files.' });
      });

      await expect(deploy()).resolves.toBe(version);
      expect(mocks.publish).toHaveBeenCalledOnce();
      expect(mocks.cache).toHaveBeenCalledWith('app', [css.hash]);
      const warnings = logger.mock.calls
        .map(([event]) => event)
        .filter((e) => e.level === 'warn');
      expect(warnings).toHaveLength(2);
      expect(skippedFiles).toMatchObject([
        {
          path: bundle.path,
          target: 'environment',
          environment: 'alpha',
          provider: 'fastly',
          httpStatus: 413,
        },
        {
          path: bundle.path,
          target: 'primary',
          provider: platform,
          sizeBytes: bundle.size,
          limitBytes: 5,
        },
      ]);
      expect(warnings.map((w) => w.data)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            provider: 'fastly',
            environment: 'alpha',
            file_name: bundle.path,
            size_bytes: bundle.size,
            http_status: 413,
          }),
          expect.objectContaining({
            provider: platform,
            target: 'primary',
            file_name: bundle.path,
            limit_bytes: 5,
          }),
        ])
      );
      for (const warning of warnings) {
        expect(warning.message).toMatch(/unavailable.*may fail to load/);
        expect(warning.data.outcome).toBe('skipped_too_large');
      }
      expect(logger).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'snapshot:assets:upload:done',
          data: expect.objectContaining({
            assets_uploaded: 0,
            assets_skipped_too_large: 1,
            bytes: 0,
            largest_assets: [],
          }),
        })
      );
    }
  );

  it('lets EdgeKV decide whether files above the bucket threshold fit without a bucket', async () => {
    const html = zeBuildAssets({
      filepath: 'index.html',
      content: Buffer.alloc(999_999),
    });
    const image = zeBuildAssets({
      filepath: 'image.png',
      content: Buffer.alloc(500_001),
    });
    const { deploy, skippedFiles } = deployment('akamai', [html, image]);
    mocks.fetch.mockImplementation(async (url: URL, init: RequestInit) => {
      const type = url.searchParams.get('type');
      const headers = new Headers(init.headers);
      if (type === 'snapshot') {
        expect(headers.has('x-ze-upload-outcomes')).toBe(false);
        return reply(200, { urls: { version } });
      }
      expect(headers.get('x-ze-upload-outcomes')).toBe('1');
      if (type === 'uploadUrl') {
        expect(url.searchParams.get('filename')).toBe(image.path);
        return new Response('No bucket', { status: 501 });
      }
      expect(type).toBe('file');
      return reply(200, {});
    });
    await expect(deploy()).resolves.toBe(version);
    expect(skippedFiles).toEqual([]);
    expect(mocks.cache).toHaveBeenCalledWith('app', [html.hash, image.hash]);
    expect(
      mocks.fetch.mock.calls.filter(([url]) => url.searchParams.get('type') === 'file')
    ).toHaveLength(2);
  });

  it('counts only successful bucket PUTs and regular uploads on the primary', async () => {
    const image = zeBuildAssets({
      filepath: 'image.png',
      content: Buffer.alloc(500_001),
    });
    const video = zeBuildAssets({
      filepath: 'movie.mp4',
      content: Buffer.alloc(500_002),
    });
    const { logger, deploy, skippedFiles } = deployment('akamai', [image, video, css]);
    mocks.fetch.mockImplementation(async (url: URL) => {
      if (url.searchParams.get('type') === 'uploadUrl') {
        return reply(200, {
          url: 'https://bucket.example/' + url.searchParams.get('filename'),
          contentType: 'application/octet-stream',
        });
      }
      if (url.pathname === '/movie.mp4') return new Response('', { status: 413 });
      return reply(200, { urls: { version } });
    });
    await expect(deploy()).resolves.toBe(version);
    expect(mocks.cache).toHaveBeenCalledWith('app', [css.hash]);
    expect(skippedFiles).toMatchObject([
      {
        path: video.path,
        target: 'primary',
        provider: 'akamai',
        storedSizeBytes: video.size,
        httpStatus: 413,
      },
    ]);
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'snapshot:assets:upload:done',
        data: expect.objectContaining({
          assets_uploaded: 2,
          assets_skipped_too_large: 1,
          bytes: image.size + css.size,
          largest_assets: [
            { path: image.path, bytes: image.size },
            { path: css.path, bytes: css.size },
          ],
        }),
      })
    );
  });

  it('keeps an AWS environment PUT refusal out of primary totals and cache decisions', async () => {
    const { logger, deploy } = deployment('cloudflare', [bundle], 'aws');
    mocks.fetch.mockImplementation(async (url: URL) => {
      if (url.pathname === '/__get_application_hash_list__')
        return reply(200, { hashes: [] });
      if (url.searchParams.get('type') === 'uploadUrl') {
        expect(url.origin).toBe(secondary);
        return reply(200, {
          outcome: 'signed',
          url: 'https://bucket.example/app.js',
          contentType: 'text/javascript',
        });
      }
      if (url.hostname === 'bucket.example') return new Response('', { status: 413 });
      return reply(200, { urls: { version } });
    });
    await expect(deploy()).resolves.toBe(version);
    expect(mocks.cache).toHaveBeenCalledWith('app', [bundle.hash]);
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        data: expect.objectContaining({
          provider: 'aws',
          environment: 'alpha',
          target: 'environment',
          http_status: 413,
          size_bytes: bundle.size,
        }),
      })
    );
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'snapshot:assets:upload:done',
        data: expect.objectContaining({ assets_uploaded: 1, bytes: bundle.size }),
      })
    );
  });

  it.each([200, 501])(
    'keeps the 20 MiB policy with a legacy AWS signer returning %i',
    async (status) => {
      const limit = 20 * 1024 * 1024;
      const exact = { ...css, size: limit };
      const over = { ...bundle, size: limit + 1 };
      const { deploy, skippedFiles } = deployment('aws', [exact, over]);
      mocks.fetch.mockImplementation(async (url: URL) => {
        if (url.searchParams.get('type') === 'uploadUrl') {
          return status === 501
            ? new Response('Not Implemented', { status })
            : reply(200, {
                url: 'https://bucket.example/' + url.searchParams.get('filename'),
                contentType: 'text/javascript',
              });
        }
        return reply(200, { urls: { version } });
      });
      await expect(deploy()).resolves.toBe(version);
      const writes = mocks.fetch.mock.calls.filter(
        ([url, opts]) => opts.method === 'PUT' || url.searchParams.get('type') === 'file'
      );
      expect(writes).toHaveLength(1);
      expect(writes[0][1].body).toEqual(css.buffer);
      expect(skippedFiles).toMatchObject([
        { path: bundle.path, sizeBytes: limit + 1, limitBytes: limit },
      ]);
      expect(mocks.cache).toHaveBeenCalledWith('app', [css.hash]);
    }
  );

  it('falls back per file for a legacy AWS signer, keeping direct file 413s nonfatal', async () => {
    const { logger, deploy } = deployment('aws', [bundle, css]);
    mocks.fetch.mockImplementation(async (url: URL) => {
      const type = url.searchParams.get('type');
      if (type === 'uploadUrl')
        return url.searchParams.get('hash') === bundle.hash
          ? new Response('Not Implemented', { status: 501 })
          : reply(202, { outcome: 'skipped_existing' });
      if (type === 'file') return new Response('', { status: 413 });
      return reply(200, { urls: { version } });
    });
    await expect(deploy()).resolves.toBe(version);
    expect(mocks.cache).toHaveBeenCalledWith('app', [css.hash]);
    expect(
      mocks.fetch.mock.calls.filter(([url]) => url.searchParams.get('type') === 'file')
    ).toHaveLength(1);
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        data: expect.objectContaining({
          provider: 'aws',
          file_name: bundle.path,
          http_status: 413,
        }),
      })
    );
  });

  it.each(['invalid signing response', 'signing 413', 'bucket 403', 'bucket 500'])(
    'propagates %s and leaves the cache unchanged',
    async (failure) => {
      const { deploy } = deployment('aws', [bundle]);
      mocks.fetch.mockImplementation(async (url: URL) => {
        if (url.searchParams.get('type') === 'uploadUrl') {
          if (failure === 'signing 413')
            return new Response('Not Implemented', { status: 413 });
          return failure === 'invalid signing response'
            ? reply(200, { message: 'Unexpected storage failure' })
            : reply(200, {
                url: 'https://bucket.example/app.js',
                contentType: 'text/javascript',
              });
        }
        if (url.hostname === 'bucket.example')
          return reply(failure === 'bucket 403' ? 403 : 500, {});
        return reply(200, { urls: { version } });
      });
      await expect(deploy()).rejects.toThrow();
      expect(mocks.cache).not.toHaveBeenCalled();
      expect(mocks.publish).not.toHaveBeenCalled();
    }
  );

  it('continues when every file is refused without writing an empty cache', async () => {
    const { logger, deploy } = deployment('custom', [bundle, css]);
    mocks.fetch.mockImplementation(async (url: URL) =>
      url.searchParams.get('type') === 'file'
        ? new Response('Not Implemented', { status: 413 })
        : reply(200, { urls: { version } })
    );
    await expect(deploy()).resolves.toBe(version);
    expect(mocks.cache).not.toHaveBeenCalled();
    expect(mocks.publish).toHaveBeenCalledOnce();
    expect(logger.mock.calls.filter(([event]) => event.level === 'warn')).toHaveLength(2);
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'snapshot:assets:upload:done',
        data: expect.objectContaining({
          assets_skipped_too_large: 2,
          assets_uploaded: 0,
          bytes: 0,
          largest_assets: [],
        }),
      })
    );
  });

  it('stops publication on a required snapshot 413', async () => {
    const { deploy } = deployment('akamai', [bundle]);
    mocks.fetch.mockImplementation(async (url: URL) =>
      url.searchParams.get('type') === 'snapshot'
        ? reply(413, { outcome: 'rejected_too_large' })
        : reply(200, {})
    );
    await expect(deploy()).rejects.toThrow();
    expect(mocks.publish).not.toHaveBeenCalled();
  });
});
