import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';

const testState = rs.hoisted(() => ({
  files: new Map<string, string>(),
  hashes: new Map<string, string>(),
  downloads: new Map<string, { source: string; hash: string }>(),
}));

const nativeCache = rs.hoisted(() => ({
  deleteFile: rs.fn(async (path: string) => {
    for (const filePath of Array.from(testState.files.keys())) {
      if (filePath === path || filePath.startsWith(`${path}/`)) {
        testState.files.delete(filePath);
        testState.hashes.delete(filePath);
      }
    }
  }),
  downloadFile: rs.fn(async (url: string, path: string) => {
    const download = testState.downloads.get(url);
    if (!download) throw Object.assign(new Error('offline'), { code: 'DOWNLOAD_ERROR' });
    testState.files.set(path, download.source);
    testState.hashes.set(path, download.hash);
    return { sha256: download.hash, bytesWritten: download.source.length };
  }),
  fileExists: rs.fn(async (path: string) =>
    Array.from(testState.files.keys()).some(
      (filePath) => filePath === path || filePath.startsWith(`${path}/`)
    )
  ),
  getCacheDirectory: rs.fn(async () => '/application-support'),
  readFile: rs.fn(async (path: string) => {
    const content = testState.files.get(path);
    if (content == null) throw new Error('missing file');
    return content;
  }),
  readVerifiedFile: rs.fn(async (path: string, expectedHash: string) => {
    const source = testState.files.get(path);
    const sha256 = testState.hashes.get(path);
    if (source == null)
      throw Object.assign(new Error('missing file'), { code: 'READ_ERROR' });
    if (sha256 !== expectedHash) {
      throw Object.assign(new Error('integrity failure'), { code: 'HASH_MISMATCH' });
    }
    return { source, sha256 };
  }),
  restart: rs.fn(),
  sha256File: rs.fn(async (path: string) => testState.hashes.get(path) ?? ''),
  sha256String: rs.fn(async (content: string) => {
    let value = 0;
    for (const character of content) value = (value * 31 + character.charCodeAt(0)) >>> 0;
    return value.toString(16).padStart(64, '0');
  }),
  writeFile: rs.fn(async (path: string, content: string) => {
    testState.files.set(path, content);
  }),
}));

rs.mock('../src/NativeMFECache', () => ({ default: nativeCache }));

import { BundleCacheLayer } from '../src/BundleCacheLayer';
import type { ManifestRelease } from '../src/types';

const MANIFEST_URL = 'https://edge.example/mf-manifest.json';
const CONTAINER_URL = 'https://edge.example/remote.container.bundle?platform=ios';
const LAZY_URL = 'https://edge.example/exposed/HydrationCard.bundle?platform=ios';
const CONTAINER_V1 = '1'.repeat(64);
const CONTAINER_V2 = '2'.repeat(64);
const LAZY_V1 = '3'.repeat(64);
const LAZY_V2 = '4'.repeat(64);

describe('BundleCacheLayer.checkForUpdates', () => {
  const originalFetch = globalThis.fetch;
  let manifestHashes: Map<string, string>;

  // The manifest lists the container and a lazily loaded exposed module.
  function currentRelease(): ManifestRelease {
    return {
      manifestId: 'remote',
      remoteName: 'remote',
      artifacts: [
        {
          bundleUrl: CONTAINER_URL,
          expectedHash: manifestHashes.get(CONTAINER_URL),
          kind: 'container',
        },
        {
          bundleUrl: LAZY_URL,
          expectedHash: manifestHashes.get(LAZY_URL),
          kind: 'exposed',
        },
      ],
    };
  }

  // The edge serves the bytes the manifest currently advertises for each URL.
  function publish(url: string, hash: string): void {
    manifestHashes.set(url, hash);
    testState.downloads.set(url, { source: `/* ${hash} */`, hash });
  }

  beforeEach(() => {
    rs.clearAllMocks();
    (globalThis as typeof globalThis & { __DEV__: boolean }).__DEV__ = false;
    testState.files.clear();
    testState.hashes.clear();
    testState.downloads.clear();
    globalThis.fetch = rs.fn(async () => ({
      ok: true,
      json: async () => ({}),
    })) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  async function coldStart(): Promise<BundleCacheLayer> {
    const layer = new BundleCacheLayer({ enablePolling: false });
    manifestHashes = new Map();
    publish(CONTAINER_URL, CONTAINER_V1);
    publish(LAZY_URL, LAZY_V1);
    layer.registerManifestRelease(currentRelease());
    layer.registerManifestSource(MANIFEST_URL, () => currentRelease(), currentRelease());
    expect((await layer.loadBundle(CONTAINER_URL)).status).toBe('downloaded');
    return layer;
  }

  it('prefetches never-loaded lazy bundles without reporting an update', async () => {
    const layer = await coldStart();
    const onUpdate = rs.fn();
    layer.events.on('update:available', onUpdate);
    publish(LAZY_URL, LAZY_V2);

    const result = await layer.checkForUpdates();

    expect(result.outcomes[0].status).toBe('staged');
    expect(result.updated).toBe(0);
    expect(onUpdate).not.toHaveBeenCalled();
    expect(layer.getStatus().pendingUpdates).toEqual([]);
    expect(nativeCache.downloadFile).toHaveBeenLastCalledWith(
      LAZY_URL,
      expect.any(String)
    );
  });

  it('reports an update when a loaded bundle hash changes', async () => {
    const layer = await coldStart();
    const onUpdate = rs.fn();
    layer.events.on('update:available', onUpdate);
    publish(CONTAINER_URL, CONTAINER_V2);

    const result = await layer.checkForUpdates();

    expect(result.updated).toBe(1);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ oldHash: CONTAINER_V1, newHash: CONTAINER_V2 })
    );
    expect(layer.getStatus().pendingUpdates).toEqual(['remote']);
  });
});
