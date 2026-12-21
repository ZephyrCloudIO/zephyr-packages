import { createHash } from 'node:crypto';
import { gunzipSync, gzip } from 'node:zlib';
import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { Snapshot, ZeBuildAsset, ZeBuildAssetsMap } from 'zephyr-edge-contract';

const mocks = rs.hoisted(() => ({ fetchWithRetries: rs.fn(), cleanTokens: rs.fn() }));

// The real `makeRequest` runs, so the edge's answers reach the code as the real errors.
rs.mock('../../http/fetch-with-retries', () => ({
  fetchWithRetries: mocks.fetchWithRetries,
}));
rs.mock('../../node-persist/token', () => ({ cleanTokens: mocks.cleanTokens }));
rs.mock('../../logging', () => ({ ze_log: { upload: rs.fn() } }));
rs.mock('node:zlib', { spy: true });

import { STORE_THRESHOLD_BYTES, uploadStoredAssets } from './upload-stored-assets';

const PRESIGNED = {
  url: 'https://bucket.example/put',
  contentType: 'image/png',
  headers: { 'x-amz-content-sha256': 'signed-hash' },
};

const appConfig = {
  PLATFORM: 'akamai',
  EDGE_URL: 'https://edge.example',
  jwt: 'write-jwt',
};

function asset(path: string, size: number): ZeBuildAsset {
  const buffer = Buffer.alloc(size, path);
  return {
    path,
    extname: path.slice(path.lastIndexOf('.')),
    hash: `hash-${path}`,
    size,
    buffer,
  };
}

function setup(assets: ZeBuildAsset[], platform = 'akamai') {
  const snapshot = {
    assets: Object.fromEntries(
      assets.map(({ path, extname, hash, size }) => [path, { path, extname, hash, size }])
    ),
  } as unknown as Snapshot;
  const assetsMap: ZeBuildAssetsMap = Object.fromEntries(assets.map((a) => [a.hash, a]));
  const logger = rs.fn();
  const engine = {
    logger: Promise.resolve(logger),
    application_configuration: Promise.resolve({ ...appConfig, PLATFORM: platform }),
  };
  return { snapshot, assetsMap, engine: engine as never, logger };
}

function reply(status: number, body: unknown = ''): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { status, text: async () => text } as Response;
}

/** The edge answers `uploadUrl` per file path; every other request succeeds. */
function edge(uploadUrl: (path: string) => Response): void {
  mocks.fetchWithRetries.mockImplementation(async (url: URL) =>
    url.searchParams.get('type') === 'uploadUrl'
      ? uploadUrl(url.searchParams.get('filename') ?? '')
      : reply(200)
  );
}

function requests(): [URL, RequestInit][] {
  return mocks.fetchWithRetries.mock.calls as [URL, RequestInit][];
}

function presigned(): URL[] {
  return requests()
    .map(([url]) => url)
    .filter((url) => url.searchParams.get('type') === 'uploadUrl');
}

function puts(): RequestInit[] {
  return requests()
    .map(([, init]) => init)
    .filter((init) => init.method === 'PUT');
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('uploadStoredAssets', () => {
  const big = asset('main.bundle', STORE_THRESHOLD_BYTES + 1);
  const small = asset('small.js', 10);
  const html = asset('index.html', STORE_THRESHOLD_BYTES + 1);

  beforeEach(() => {
    mocks.fetchWithRetries.mockReset();
    mocks.cleanTokens.mockReset();
    rs.mocked(gzip).mockClear();
    edge(() => reply(200, PRESIGNED));
  });

  it('stores large assets gzipped, records store, and leaves the rest for EdgeKV', async () => {
    const { snapshot, assetsMap, engine } = setup([big, small, html]);

    const { regularAssets, storedHashes } = await uploadStoredAssets(
      engine,
      snapshot,
      assetsMap,
      [big, small, html]
    );

    expect(regularAssets.map((a) => a.path)).toEqual(['small.js', 'index.html']);
    expect([...storedHashes]).toEqual([big.hash]);
    const store = snapshot.assets['main.bundle']?.store;
    expect(store).toMatchObject({ encoding: 'gzip' });
    expect(snapshot.assets['index.html']?.store).toBeUndefined();

    expect(presigned()[0]?.searchParams.get('hash')).toBe(store?.object);
    expect(requests()[0]?.[1].headers).toMatchObject({
      'x-ze-upload-outcomes': '1',
      'x-file-size': String(big.size),
      'x-stored-size': String(store?.size),
    });
    const [put] = puts();
    expect(mocks.fetchWithRetries.mock.calls[0][3]).toBeUndefined();
    expect(mocks.fetchWithRetries.mock.calls[1][3]).toBe(120_000);
    expect(put).not.toHaveProperty('deadlineMs');
    expect(put?.headers).toEqual({
      'x-amz-content-sha256': 'signed-hash',
      'Content-Type': PRESIGNED.contentType,
      'Content-Encoding': 'gzip',
    });
    const body = put?.body as Buffer;
    expect(body.length).toBe(store?.size);
    expect(sha256(body)).toBe(store?.object);
    expect(gunzipSync(body).equals(big.buffer as Buffer)).toBe(true);
  });

  it.each([
    [
      'a worker returning Problem Details',
      501,
      { status: 501, title: 'Not Implemented' },
    ],
    [
      'a worker without a bucket (501)',
      501,
      'Object storage is not configured for this worker.',
    ],
    ['a worker released before stored assets', 501, 'Not Implemented'],
  ])(
    'keeps every asset for EdgeKV and gzips only the probe for %s',
    async (_name, status, body) => {
      edge(() => reply(status, body));
      const others = [asset('b.bundle', big.size), asset('c.bundle', big.size)];
      const { snapshot, assetsMap, engine } = setup([big, ...others, small]);

      const { regularAssets, storedHashes } = await uploadStoredAssets(
        engine,
        snapshot,
        assetsMap,
        [big, ...others, small]
      );

      expect(regularAssets).toEqual([big, ...others, small]);
      expect(storedHashes.size).toBe(0);
      expect(Object.values(snapshot.assets).some((a) => a.store)).toBe(false);
      expect(mocks.fetchWithRetries).toHaveBeenCalledTimes(1);
      expect(gzip).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps document types, manifests and pre-gzipped files out of the signer', async () => {
    const files = [
      'index.htm',
      'page.HTML',
      'page.xhtml',
      'image.SVG',
      'data.xml',
      'app.gz',
      'zephyr-manifest.json',
    ].map((path) => asset(path, big.size));
    const { snapshot, assetsMap, engine } = setup(files);
    const result = await uploadStoredAssets(engine, snapshot, assetsMap, files);
    expect(result.regularAssets).toEqual(files);
    expect(mocks.fetchWithRetries).not.toHaveBeenCalled();
    expect(gzip).not.toHaveBeenCalled();
  });

  it('keeps assets the edge refuses to store (415) for EdgeKV and stores the others', async () => {
    edge((path) =>
      path.endsWith('.other')
        ? reply(415, { status: 415, title: 'Unsupported Media Type' })
        : reply(200, PRESIGNED)
    );
    const first = asset('first.other', big.size);
    const last = asset('last.other', big.size);
    const { snapshot, assetsMap, engine } = setup([first, big, last]);

    const { regularAssets, storedHashes } = await uploadStoredAssets(
      engine,
      snapshot,
      assetsMap,
      [first, big, last]
    );

    expect(regularAssets).toEqual([first, last]);
    expect([...storedHashes]).toEqual([big.hash]);
    expect(snapshot.assets[first.path]?.store).toBeUndefined();
    expect(snapshot.assets[last.path]?.store).toBeUndefined();
    expect(snapshot.assets['main.bundle']?.store).toBeDefined();
    expect(puts()).toHaveLength(1);
  });

  it('routes by encoded KV bytes, leaving exact-limit files and the manifest in KV', async () => {
    const exact = asset('exact.js', 500_000);
    const binary = asset('image.png', 250_001);
    (binary.buffer as Buffer).fill(0xff);
    const manifest = asset('zephyr-manifest.json', 500_001);
    const inputs = [exact, binary, manifest];
    const { snapshot, assetsMap, engine } = setup(inputs);
    const result = await uploadStoredAssets(engine, snapshot, assetsMap, inputs);
    expect(result.regularAssets.map((a) => a.path)).toEqual([exact.path, manifest.path]);
    expect([...result.storedHashes]).toEqual([binary.hash]);
    expect(presigned()).toHaveLength(1);
  });

  it('records an oversized object from the signing response without a PUT or EdgeKV retry', async () => {
    const { snapshot, assetsMap, engine, logger } = setup([big]);
    const skip = {
      outcome: 'skipped_too_large',
      size_bytes: 6_000_000_000,
      stored_size_bytes: 5_000_000_001,
      limit_bytes: 5_000_000_000,
    };
    edge(() => reply(202, skip));
    const result = await uploadStoredAssets(engine, snapshot, assetsMap, [big]);
    expect(puts()).toHaveLength(0);
    expect(result.regularAssets).toEqual([]);
    expect(result.skippedHashes?.has(big.hash)).toBe(true);
    expect(snapshot.assets[big.path]?.store).toBeUndefined();
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        message: expect.stringMatching(
          /Akamai Object Storage.*5 GB \(5000000000 bytes\)/
        ),
        data: expect.objectContaining({
          ...skip,
          storage: 'object_storage',
          file_name: big.path,
          provider: 'akamai',
        }),
      })
    );
  });

  it('stores already-compressed types as they are', async () => {
    const image = asset('photo.png', big.size);
    const { snapshot, assetsMap, engine } = setup([image]);

    await uploadStoredAssets(engine, snapshot, assetsMap, [image]);

    const raw = image.buffer as Buffer;
    expect(snapshot.assets['photo.png']?.store).toEqual({
      object: sha256(raw),
      size: raw.length,
    });
    const [put] = puts();
    expect(put?.headers).toEqual({
      ...PRESIGNED.headers,
      'Content-Type': PRESIGNED.contentType,
    });
    expect(put?.body).toEqual(raw);
    expect(gzip).not.toHaveBeenCalled();
  });

  it('warns on a refused bucket PUT without recording a stored object or retrying EdgeKV', async () => {
    mocks.fetchWithRetries
      .mockResolvedValueOnce(reply(200, PRESIGNED))
      .mockResolvedValueOnce(reply(413, { size_bytes: 1234, limit_bytes: 1000 }));
    const { snapshot, assetsMap, engine, logger } = setup([big]);
    const result = await uploadStoredAssets(engine, snapshot, assetsMap, [big]);
    expect(result.regularAssets).toEqual([]);
    expect(result.storedHashes.size).toBe(0);
    expect(result.skippedHashes?.has(big.hash)).toBe(true);
    expect(snapshot.assets[big.path]?.store).toBeUndefined();
    expect(logger).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warn',
        data: expect.objectContaining({
          provider: 'akamai',
          file_name: big.path,
          http_status: 413,
          size_bytes: big.size,
          stored_size_bytes: (puts()[0].body as Buffer).length,
          limit_bytes: 1000,
        }),
      })
    );
  });

  it('fails the upload and leaves the snapshot untouched when a PUT fails', async () => {
    mocks.fetchWithRetries
      .mockResolvedValueOnce(reply(200, PRESIGNED))
      .mockResolvedValueOnce(reply(400, 'bad signature'));
    const { snapshot, assetsMap, engine } = setup([big]);

    await expect(
      uploadStoredAssets(engine, snapshot, assetsMap, [big])
    ).rejects.toThrow();
    expect(snapshot.assets['main.bundle']?.store).toBeUndefined();
  });

  it.each([401, 403])(
    'reports a %i from the bucket as a refused upload and keeps Zephyr credentials',
    async (status) => {
      mocks.fetchWithRetries
        .mockResolvedValueOnce(reply(200, PRESIGNED))
        .mockResolvedValueOnce(reply(status, '<Error>SignatureDoesNotMatch</Error>'));
      const { snapshot, assetsMap, engine } = setup([big]);

      const error = await uploadStoredAssets(engine, snapshot, assetsMap, [big]).catch(
        (e: unknown) => e
      );
      expect(String((error as Error).cause)).toContain(
        `The storage bucket refused the upload of main.bundle (HTTP ${status})`
      );
      expect(mocks.cleanTokens).not.toHaveBeenCalled();
    }
  );

  it('does nothing on other platforms', async () => {
    const { snapshot, assetsMap, engine } = setup([big], 'cloudflare');

    const { regularAssets } = await uploadStoredAssets(engine, snapshot, assetsMap, [
      big,
    ]);

    expect(regularAssets).toEqual([big]);
    expect(mocks.fetchWithRetries).not.toHaveBeenCalled();
  });
});
