import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';

const nativeCache = rs.hoisted(() => ({
  deleteFile: rs.fn(async () => undefined),
  downloadFile: rs.fn(),
  fileExists: rs.fn(async () => false),
  getDocumentDirectory: rs.fn(async () => '/documents'),
  getFileSize: rs.fn(async () => 0),
  readFile: rs.fn(async () => ''),
  writeFile: rs.fn(async () => undefined),
  restart: rs.fn(),
}));

rs.mock('../src/NativeMFECache', () => ({ default: nativeCache }));

import { BundleCacheLayer } from '../src/BundleCacheLayer';

const MANIFEST_URL = 'https://edge.example/mf-manifest.json';
const ZEPHYR_MANIFEST_URL = 'https://edge.example/zephyr-manifest.json';
const CONTAINER_URL = 'https://edge.example/remote.container.bundle?platform=ios';
const LAZY_URL = 'https://edge.example/exposed/HydrationCard.bundle?platform=ios';

describe('BundleCacheLayer.checkForUpdates', () => {
  const originalFetch = globalThis.fetch;
  let manifestHashes: Map<string, string>;
  // ETag served for zephyr-manifest.json; undefined answers 404 (no validator).
  let zephyrManifestEtag: string | undefined;
  // Makes requests for zephyr-manifest.json fail, as when it can't be reached.
  let zephyrManifestDown: boolean;
  // Status zephyr-manifest.json answers with instead, as during an edge incident.
  let zephyrManifestStatus: number | undefined;

  function fetchCalls(url: string): number {
    return rs
      .mocked(globalThis.fetch)
      .mock.calls.filter(([input]) => String(input) === url).length;
  }

  beforeEach(() => {
    rs.clearAllMocks();
    nativeCache.fileExists.mockResolvedValue(false);
    (globalThis as { __ZEPHYR__?: unknown }).__ZEPHYR__ = undefined;
    zephyrManifestEtag = undefined;
    zephyrManifestDown = false;
    zephyrManifestStatus = undefined;
    globalThis.fetch = rs.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input) !== ZEPHYR_MANIFEST_URL) return Response.json({});
        if (zephyrManifestDown) throw new TypeError('Network request failed');
        if (zephyrManifestStatus)
          return new Response(null, { status: zephyrManifestStatus });
        if (!zephyrManifestEtag) return new Response('not found', { status: 404 });
        if (new Headers(init?.headers).get('If-None-Match') === zephyrManifestEtag) {
          return new Response(null, { status: 304 });
        }
        return Response.json(
          { version: zephyrManifestEtag },
          { headers: { ETag: zephyrManifestEtag } }
        );
      }
    ) as unknown as typeof fetch;
    // downloadFile reports the hash the manifest currently advertises for that URL
    nativeCache.downloadFile.mockImplementation(async (url: string) => ({
      sha256: manifestHashes.get(url),
      bytesWritten: 1,
    }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function coldStart(): Promise<BundleCacheLayer> {
    const layer = new BundleCacheLayer();
    manifestHashes = new Map([
      [CONTAINER_URL, 'container-v1'],
      [LAZY_URL, 'lazy-v1'],
    ]);
    layer.registerBundleHash(CONTAINER_URL, 'container-v1');
    layer.registerManifestSource(MANIFEST_URL, () => new Map(manifestHashes));
    expect(await layer.loadBundle(CONTAINER_URL)).toEqual({ status: 'downloaded' });
    nativeCache.fileExists.mockResolvedValue(true);
    return layer;
  }

  it('prefetches never-loaded lazy bundles without reporting an update', async () => {
    const layer = await coldStart();
    const onUpdate = rs.fn();
    layer.events.on('update:available', onUpdate);

    const result = await layer.checkForUpdates();

    expect(result.updated).toBe(0);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(layer.getStatus().pendingUpdates).toEqual([]);
    expect(nativeCache.downloadFile).toHaveBeenCalledWith(LAZY_URL, expect.any(String));
  });

  it('reports an update when a loaded bundle hash changes', async () => {
    const layer = await coldStart();
    const onUpdate = rs.fn();
    layer.events.on('update:available', onUpdate);
    manifestHashes.set(CONTAINER_URL, 'container-v2');

    const result = await layer.checkForUpdates();

    expect(result.updated).toBe(1);
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ oldHash: 'container-v1', newHash: 'container-v2' })
    );
    expect(layer.getStatus().pendingUpdates).toEqual(['remote']);
  });

  it('hands each manifest it fetched to the embedded-remotes runtime', async () => {
    const layer = await coldStart();
    const persistManifest = rs.fn();
    globalThis.__ZEPHYR__ = {
      version: 1,
      runtime: {
        embeddedRemotes: {
          owns: () => false,
          load: async () => undefined,
          persistManifest,
        },
      },
    };

    await layer.checkForUpdates();

    expect(persistManifest).toHaveBeenCalledWith(MANIFEST_URL, {});
  });

  it('counts a version as cached only when every bundle is cached at its hash', async () => {
    const layer = await coldStart();

    // Only the container has loaded.
    expect(await layer.hasCachedBundles(manifestHashes)).toBe(false);
    expect(await layer.hasCachedBundles(new Map([[CONTAINER_URL, 'container-v2']]))).toBe(
      false
    );

    // The update check prefetches the lazy bundle.
    await layer.checkForUpdates();

    expect(await layer.hasCachedBundles(manifestHashes)).toBe(true);
  });

  it('reports an update for a bundle that loaded through the network fallback', async () => {
    const layer = new BundleCacheLayer();
    manifestHashes = new Map([[CONTAINER_URL, 'container-v1']]);
    layer.registerManifestSource(MANIFEST_URL, () => new Map(manifestHashes));
    // No registered hash: the cache skips and register.ts evaluates it from the network.
    expect(await layer.loadBundle(CONTAINER_URL)).toEqual({ status: 'skipped' });
    const onUpdate = rs.fn();
    layer.events.on('update:available', onUpdate);

    expect((await layer.checkForUpdates()).updated).toBe(0);
    expect(onUpdate).not.toHaveBeenCalled();

    nativeCache.fileExists.mockResolvedValue(true);
    manifestHashes.set(CONTAINER_URL, 'container-v2');
    const result = await layer.checkForUpdates();

    expect(result.updated).toBe(1);
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ oldHash: 'container-v1', newHash: 'container-v2' })
    );
    expect(layer.getStatus().pendingUpdates).toEqual(['remote']);
  });

  it('skips the bundle manifest while zephyr-manifest.json keeps its ETag', async () => {
    zephyrManifestEtag = 'W/"v1"';
    const layer = await coldStart();
    const onUpdate = rs.fn();
    layer.events.on('update:available', onUpdate);

    // The first poll checks the bundle manifest and prefetches never-loaded bundles.
    expect((await layer.checkForUpdates()).checked).toBe(2);
    expect(fetchCalls(MANIFEST_URL)).toBe(1);
    expect(nativeCache.downloadFile).toHaveBeenCalledWith(LAZY_URL, expect.any(String));

    // Unchanged ETag: 304, no bundle manifest request, no downloads.
    nativeCache.downloadFile.mockClear();
    const unchanged = await layer.checkForUpdates();
    expect(unchanged).toEqual({ updated: 0, checked: 2, applied: false });
    expect(fetchCalls(MANIFEST_URL)).toBe(1);
    expect(nativeCache.downloadFile).not.toHaveBeenCalled();

    // Changed ETag: the bundle manifest is checked and the update reported.
    zephyrManifestEtag = 'W/"v2"';
    manifestHashes.set(CONTAINER_URL, 'container-v2');
    const result = await layer.checkForUpdates();

    expect(result.updated).toBe(1);
    expect(fetchCalls(MANIFEST_URL)).toBe(2);
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ oldHash: 'container-v1', newHash: 'container-v2' })
    );
  });

  it('retries a failed pre-download while the ETag is unchanged', async () => {
    zephyrManifestEtag = 'W/"v1"';
    const layer = await coldStart();
    const onUpdate = rs.fn();
    layer.events.on('update:available', onUpdate);
    await layer.checkForUpdates();

    zephyrManifestEtag = 'W/"v2"';
    manifestHashes.set(CONTAINER_URL, 'container-v2');
    nativeCache.downloadFile.mockRejectedValueOnce(new Error('connection lost'));
    expect((await layer.checkForUpdates()).updated).toBe(0);
    expect(onUpdate).not.toHaveBeenCalled();

    const retried = await layer.checkForUpdates();

    expect(retried.updated).toBe(1);
    expect(fetchCalls(MANIFEST_URL)).toBe(2);
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ oldHash: 'container-v1', newHash: 'container-v2' })
    );
  });

  it('prefetches again after the cache is cleared', async () => {
    zephyrManifestEtag = 'W/"v1"';
    const layer = await coldStart();
    await layer.checkForUpdates();

    await layer.clearCache();
    nativeCache.downloadFile.mockClear();
    const result = await layer.checkForUpdates();

    expect(result).toEqual({ updated: 0, checked: 2, applied: false });
    expect(fetchCalls(MANIFEST_URL)).toBe(1);
    expect(nativeCache.downloadFile).toHaveBeenCalledWith(LAZY_URL, expect.any(String));
  });

  it("checks the bundle manifest when zephyr-manifest.json can't be reached", async () => {
    zephyrManifestEtag = 'W/"v1"';
    zephyrManifestDown = true;
    const layer = await coldStart();
    manifestHashes.set(CONTAINER_URL, 'container-v2');

    expect((await layer.checkForUpdates()).updated).toBe(1);
    expect(fetchCalls(MANIFEST_URL)).toBe(1);

    // Reachable again: the next check takes the ETag, the one after is validated by it.
    zephyrManifestDown = false;
    await layer.checkForUpdates();
    expect(fetchCalls(MANIFEST_URL)).toBe(2);
    await layer.checkForUpdates();
    expect(fetchCalls(MANIFEST_URL)).toBe(2);
  });

  it('asks for zephyr-manifest.json again after a server error', async () => {
    zephyrManifestEtag = 'W/"v1"';
    zephyrManifestStatus = 503;
    const layer = await coldStart();

    await layer.checkForUpdates();
    expect(fetchCalls(MANIFEST_URL)).toBe(1);

    // The edge recovers: the next check takes the ETag, the one after is validated by it.
    zephyrManifestStatus = undefined;
    await layer.checkForUpdates();
    await layer.checkForUpdates();

    expect(fetchCalls(ZEPHYR_MANIFEST_URL)).toBe(3);
    expect(fetchCalls(MANIFEST_URL)).toBe(2);
  });

  it('stops asking for zephyr-manifest.json once it answers without an ETag', async () => {
    const layer = await coldStart();

    await layer.checkForUpdates();
    await layer.checkForUpdates();

    expect(fetchCalls(ZEPHYR_MANIFEST_URL)).toBe(1);
    expect(fetchCalls(MANIFEST_URL)).toBe(2);
  });
});
