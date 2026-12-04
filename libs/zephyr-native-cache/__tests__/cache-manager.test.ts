import { beforeEach, describe, expect, it, rs } from '@rstest/core';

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
  getDocumentDirectory: rs.fn(async () => '/documents'),
  getFileSize: rs.fn(async () => 0),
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

import { CacheManager } from '../src/CacheManager';
import { BundleCacheLayer } from '../src/BundleCacheLayer';
import { NativeCacheLoadError } from '../src/NativeCacheError';
import { extractManifestRelease } from '../src/runtime-plugin';
import type { ManifestRelease } from '../src/types';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const BUNDLE_URL = 'https://edge.example/app.bundle?platform=ios';
const EXPOSED_URL = 'https://edge.example/exposed/card.bundle';
const OFFLINE_BUNDLE_URL = 'https://edge.example/app.bundle';

function release(hash: string): ManifestRelease {
  return {
    manifestId: 'remote',
    remoteName: 'remote',
    artifacts: [{ bundleUrl: BUNDLE_URL, expectedHash: hash, kind: 'container' }],
  };
}

describe('CacheManager generation transactions', () => {
  beforeEach(() => {
    rs.clearAllMocks();
    (globalThis as typeof globalThis & { __DEV__: boolean }).__DEV__ = false;
    testState.files.clear();
    testState.hashes.clear();
    testState.downloads.clear();
    // Not a Zephyr host unless a test says otherwise.
    globalThis.fetch = rs.fn(async () => new Response('not found', { status: 404 }));
  });

  it('rejects a release with a missing hash before downloading', async () => {
    const manager = new CacheManager();
    await manager.initialize();

    const outcome = await manager.stageGeneration({
      ...release(HASH_A),
      artifacts: [{ bundleUrl: BUNDLE_URL, expectedHash: undefined, kind: 'container' }],
    });

    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toBe('missing-hash');
    expect(nativeCache.downloadFile).not.toHaveBeenCalled();
  });

  it('does not expose a partially downloaded multi-bundle generation', async () => {
    const secondUrl = 'https://edge.example/exposed/card.bundle';
    testState.downloads.set(BUNDLE_URL, { source: 'container', hash: HASH_A });
    testState.downloads.set(secondUrl, { source: 'card', hash: HASH_C });
    const manager = new CacheManager();
    await manager.initialize();

    const outcome = await manager.stageGeneration({
      manifestId: 'remote',
      remoteName: 'remote',
      artifacts: [
        { bundleUrl: BUNDLE_URL, expectedHash: HASH_A, kind: 'container' },
        { bundleUrl: secondUrl, expectedHash: HASH_B, kind: 'exposed' },
      ],
    });

    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toBe('hash-mismatch');
    expect(outcome.artifacts.map((artifact) => artifact.status)).toEqual([
      'cleaned',
      'failed',
    ]);
    expect(manager.getAllMetadata()).toEqual([]);
    expect(nativeCache.deleteFile).toHaveBeenCalledWith(
      expect.stringContaining('/staging/')
    );
  });

  it('downloads the original request URL while using a canonical cache identity', async () => {
    const signedUrl = 'https://edge.example/app.bundle?token=signed&t=123';
    testState.downloads.set(signedUrl, { source: 'container', hash: HASH_A });
    const manager = new CacheManager();
    await manager.initialize();

    await manager.stageGeneration({
      manifestId: 'remote',
      remoteName: 'remote',
      artifacts: [{ bundleUrl: signedUrl, expectedHash: HASH_A, kind: 'container' }],
    });

    expect(nativeCache.downloadFile).toHaveBeenCalledWith(
      signedUrl,
      expect.stringContaining('/staging/')
    );
  });

  it('retains one complete previous generation after promotion', async () => {
    testState.downloads.set(BUNDLE_URL, { source: '/* version one */', hash: HASH_A });
    const manager = new CacheManager();
    await manager.initialize();
    const firstStage = await manager.stageGeneration(release(HASH_A));
    await manager.activateStagedGeneration(firstStage.manifestId);
    const firstPath = manager.getAllMetadata()[0].filePath;

    testState.downloads.set(BUNDLE_URL, { source: 'version two', hash: HASH_B });
    const secondStage = await manager.stageGeneration(release(HASH_B));
    await manager.activateStagedGeneration(secondStage.manifestId);

    expect(manager.getAllMetadata()[0].bundleHash).toBe(HASH_B);
    expect(testState.files.has(firstPath)).toBe(true);
    const previous = await manager.getVerifiedPreviousBundle(BUNDLE_URL);
    expect(previous?.artifact.bundleHash).toBe(HASH_A);
  });

  it('keeps the old active generation when atomic activation persistence fails', async () => {
    testState.downloads.set(BUNDLE_URL, { source: '/* version one */', hash: HASH_A });
    const manager = new CacheManager();
    await manager.initialize();
    await manager.stageGeneration(release(HASH_A));
    await manager.activateStagedGeneration('remote');

    testState.downloads.set(BUNDLE_URL, { source: 'version two', hash: HASH_B });
    await manager.stageGeneration(release(HASH_B));
    nativeCache.writeFile.mockRejectedValueOnce(new Error('disk full'));
    const activation = await manager.activateStagedGeneration('remote');

    expect(activation.status).toBe('failed');
    expect(activation.reason).toBe('activation-failure');
    expect(manager.getAllMetadata()[0].bundleHash).toBe(HASH_A);
  });

  it('cleans a staged generation that fails activation-time verification', async () => {
    testState.downloads.set(BUNDLE_URL, { source: 'candidate', hash: HASH_A });
    const manager = new CacheManager();
    await manager.initialize();
    await manager.stageGeneration(release(HASH_A));
    const stagedPath = nativeCache.downloadFile.mock.calls[0][1];
    testState.hashes.set(stagedPath, HASH_B);

    const activation = await manager.activateStagedGeneration('remote');

    expect(activation.status).toBe('failed');
    expect(activation.reason).toBe('corrupt-cache');
    expect(manager.getAllMetadata()).toEqual([]);
    expect(testState.files.has(stagedPath)).toBe(false);
  });

  it('atomically rolls back to the previous verified generation', async () => {
    testState.downloads.set(BUNDLE_URL, { source: 'version one', hash: HASH_A });
    const manager = new CacheManager();
    await manager.initialize();
    await manager.stageGeneration(release(HASH_A));
    await manager.activateStagedGeneration('remote');
    testState.downloads.set(BUNDLE_URL, { source: 'version two', hash: HASH_B });
    await manager.stageGeneration(release(HASH_B));
    await manager.activateStagedGeneration('remote');

    const outcome = await manager.rollbackGeneration('remote');

    expect(outcome.status).toBe('rolled-back');
    expect(manager.getAllMetadata()[0].bundleHash).toBe(HASH_A);
  });

  it('recovers the old active generation when the process stops before promotion', async () => {
    testState.downloads.set(BUNDLE_URL, { source: 'version one', hash: HASH_A });
    const manager = new CacheManager();
    await manager.initialize();
    await manager.stageGeneration(release(HASH_A));
    await manager.activateStagedGeneration('remote');
    testState.downloads.set(BUNDLE_URL, { source: 'version two', hash: HASH_B });
    await manager.stageGeneration(release(HASH_B));

    const recovered = new CacheManager();
    await recovered.initialize();

    expect(recovered.getAllMetadata()[0].bundleHash).toBe(HASH_A);
  });

  it('recovers the complete new generation after atomic promotion', async () => {
    testState.downloads.set(BUNDLE_URL, { source: 'version one', hash: HASH_A });
    const manager = new CacheManager();
    await manager.initialize();
    await manager.stageGeneration(release(HASH_A));
    await manager.activateStagedGeneration('remote');
    testState.downloads.set(BUNDLE_URL, { source: 'version two', hash: HASH_B });
    await manager.stageGeneration(release(HASH_B));
    await manager.activateStagedGeneration('remote');

    const recovered = new CacheManager();
    await recovered.initialize();

    expect(recovered.getAllMetadata()[0].bundleHash).toBe(HASH_B);
    expect(
      (await recovered.getVerifiedPreviousBundle(BUNDLE_URL))?.artifact.bundleHash
    ).toBe(HASH_A);
  });
});

describe('BundleCacheLayer fail-closed loading', () => {
  beforeEach(() => {
    rs.clearAllMocks();
    (globalThis as typeof globalThis & { __DEV__: boolean }).__DEV__ = false;
    testState.files.clear();
    testState.hashes.clear();
    testState.downloads.clear();
    globalThis.fetch = rs.fn(async () => new Response('not found', { status: 404 }));
    delete (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue;
  });

  it('throws a typed error instead of evaluating when the expected hash is missing', async () => {
    const layer = new BundleCacheLayer({ enablePolling: false });
    layer.registerManifestRelease({
      ...release(HASH_A),
      artifacts: [{ bundleUrl: BUNDLE_URL, expectedHash: undefined, kind: 'container' }],
    });

    await expect(layer.loadBundle(BUNDLE_URL)).rejects.toMatchObject({
      name: 'NativeCacheLoadError',
      reason: 'missing-hash',
    });
    expect(nativeCache.downloadFile).not.toHaveBeenCalled();
  });

  it('rejects a downloaded mismatch without evaluating candidate bytes', async () => {
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "unverified";',
      hash: HASH_B,
    });
    const layer = new BundleCacheLayer({ enablePolling: false });
    layer.registerManifestRelease(release(HASH_A));

    await expect(layer.loadBundle(BUNDLE_URL)).rejects.toBeInstanceOf(
      NativeCacheLoadError
    );
    expect(
      (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue
    ).toBeUndefined();
  });

  it('preserves the active generation and resets after candidate evaluation fails', async () => {
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "v1";',
      hash: HASH_A,
    });
    const layer = new BundleCacheLayer({ enablePolling: false });
    layer.registerManifestRelease(release(HASH_A));
    await layer.loadBundle(BUNDLE_URL);

    testState.downloads.set(BUNDLE_URL, {
      source: 'throw new Error("candidate failed");',
      hash: HASH_B,
    });
    layer.registerManifestRelease(release(HASH_B));
    await expect(layer.loadBundle(BUNDLE_URL)).rejects.toMatchObject({
      reason: 'evaluation-failure',
    });

    expect(layer.getLoadedBundles()[0].bundleHash).toBe(HASH_A);
    expect(nativeCache.restart).toHaveBeenCalled();
    expect(
      (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue
    ).toBe('v1');
    await expect(layer.loadBundle(BUNDLE_URL)).rejects.toMatchObject({
      reason: 'runtime-poisoned',
    });
  });

  it('quarantines a rejected generation and uses known-good code after restart', async () => {
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "v1";',
      hash: HASH_A,
    });
    const firstContext = new BundleCacheLayer({ enablePolling: false });
    firstContext.registerManifestRelease(release(HASH_A));
    await firstContext.loadBundle(BUNDLE_URL);
    testState.downloads.set(BUNDLE_URL, {
      source: 'throw new Error("candidate failed");',
      hash: HASH_B,
    });
    firstContext.registerManifestRelease(release(HASH_B));
    await expect(firstContext.loadBundle(BUNDLE_URL)).rejects.toMatchObject({
      reason: 'evaluation-failure',
    });
    const downloadsBeforeRestart = nativeCache.downloadFile.mock.calls.length;

    const restartedContext = new BundleCacheLayer({ enablePolling: false });
    restartedContext.registerManifestRelease(release(HASH_B));
    const result = await restartedContext.loadBundle(BUNDLE_URL);

    expect(result.status).toBe('cache-hit');
    expect(result.candidateOutcome?.reason).toBe('evaluation-failure');
    expect(nativeCache.downloadFile).toHaveBeenCalledTimes(downloadsBeforeRestart);
    expect(
      (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue
    ).toBe('v1');
  });

  it('quarantines an active generation when a later artifact fails evaluation', async () => {
    const graph = (containerHash: string, exposedHash: string): ManifestRelease => ({
      manifestId: 'remote',
      remoteName: 'remote',
      artifacts: [
        { bundleUrl: BUNDLE_URL, expectedHash: containerHash, kind: 'container' },
        { bundleUrl: EXPOSED_URL, expectedHash: exposedHash, kind: 'exposed' },
      ],
    });
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "container-v1";',
      hash: HASH_A,
    });
    testState.downloads.set(EXPOSED_URL, {
      source: 'globalThis.__mfeTestValue = "exposed-v1";',
      hash: HASH_A,
    });
    const firstContext = new BundleCacheLayer({ enablePolling: false });
    firstContext.registerManifestRelease(graph(HASH_A, HASH_A));
    await firstContext.loadBundle(BUNDLE_URL);

    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "container-v2";',
      hash: HASH_B,
    });
    testState.downloads.set(EXPOSED_URL, {
      source: 'throw new Error("exposed failed");',
      hash: HASH_C,
    });
    firstContext.registerManifestRelease(graph(HASH_B, HASH_C));
    await firstContext.loadBundle(BUNDLE_URL);
    await expect(firstContext.loadBundle(EXPOSED_URL)).rejects.toMatchObject({
      reason: 'evaluation-failure',
    });
    const downloadsBeforeRestart = nativeCache.downloadFile.mock.calls.length;

    const restartedContext = new BundleCacheLayer({ enablePolling: false });
    restartedContext.registerManifestRelease(graph(HASH_B, HASH_C));
    const result = await restartedContext.loadBundle(EXPOSED_URL);

    expect(result.status).toBe('cache-hit');
    expect(result.candidateOutcome?.reason).toBe('evaluation-failure');
    expect(nativeCache.downloadFile).toHaveBeenCalledTimes(downloadsBeforeRestart);
    expect(
      (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue
    ).toBe('exposed-v1');
  });

  it('does not execute an active bundle when the current manifest hash is invalid', async () => {
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "v1";',
      hash: HASH_A,
    });
    const layer = new BundleCacheLayer({ enablePolling: false });
    layer.registerManifestRelease(release(HASH_A));
    await layer.loadBundle(BUNDLE_URL);
    (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue =
      'sentinel';
    layer.registerManifestRelease({
      ...release(HASH_A),
      artifacts: [{ bundleUrl: BUNDLE_URL, expectedHash: 'invalid', kind: 'container' }],
    });

    await expect(layer.loadBundle(BUNDLE_URL)).rejects.toMatchObject({
      reason: 'malformed-hash',
    });
    expect(
      (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue
    ).toBe('sentinel');
  });

  it('does not execute an active bundle when the current manifest hash is missing', async () => {
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "v1";',
      hash: HASH_A,
    });
    const layer = new BundleCacheLayer({ enablePolling: false });
    layer.registerManifestRelease(release(HASH_A));
    await layer.loadBundle(BUNDLE_URL);
    (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue =
      'sentinel';
    layer.registerManifestRelease({
      ...release(HASH_A),
      artifacts: [{ bundleUrl: BUNDLE_URL, expectedHash: undefined, kind: 'container' }],
    });

    await expect(layer.loadBundle(BUNDLE_URL)).rejects.toMatchObject({
      reason: 'missing-hash',
    });
    expect(
      (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue
    ).toBe('sentinel');
  });

  it('returns a typed rollback outcome when previous bytes are corrupt', async () => {
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "v1";',
      hash: HASH_A,
    });
    const layer = new BundleCacheLayer({ enablePolling: false });
    layer.registerManifestRelease(release(HASH_A));
    await layer.loadBundle(BUNDLE_URL);
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "v2";',
      hash: HASH_B,
    });
    layer.registerManifestRelease(release(HASH_B));
    await layer.loadBundle(BUNDLE_URL);
    const diskState = JSON.parse(
      testState.files.get('/application-support/mfe-bundles/state-v2.json')!
    );
    const previousPath = `/application-support/mfe-bundles/${diskState.previous.remote.artifacts[0].filePath}`;
    testState.hashes.set(previousPath, HASH_C);

    const outcome = await layer.rollback('remote');

    expect(outcome).toMatchObject({
      status: 'failed',
      reason: 'rollback-failure',
      artifacts: [
        {
          bundleUrl: BUNDLE_URL,
          status: 'failed',
          reason: 'corrupt-cache',
        },
      ],
    });
    expect(layer.getLoadedBundles()[0].bundleHash).toBe(HASH_B);
    expect(nativeCache.restart).not.toHaveBeenCalled();
  });

  it('returns a typed rollback outcome when previous validation fails', async () => {
    let rejectVersionOne = false;
    testState.downloads.set(BUNDLE_URL, { source: '/* version one */', hash: HASH_A });
    const layer = new BundleCacheLayer({
      enablePolling: false,
      validateBundle: (_url, source) => {
        if (rejectVersionOne && source === '/* version one */') {
          throw new Error('smoke validation failed');
        }
      },
    });
    layer.registerManifestRelease(release(HASH_A));
    await layer.loadBundle(BUNDLE_URL);
    testState.downloads.set(BUNDLE_URL, { source: '/* version two */', hash: HASH_B });
    layer.registerManifestRelease(release(HASH_B));
    await layer.loadBundle(BUNDLE_URL);
    rejectVersionOne = true;

    const outcome = await layer.rollback('remote');

    expect(outcome).toMatchObject({
      status: 'failed',
      reason: 'rollback-failure',
      artifacts: [
        {
          bundleUrl: BUNDLE_URL,
          status: 'failed',
          reason: 'evaluation-failure',
        },
      ],
    });
    expect(layer.getLoadedBundles()[0].bundleHash).toBe(HASH_B);
  });

  it('poisons the old runtime after a successful manual rollback', async () => {
    testState.downloads.set(BUNDLE_URL, { source: '/* version one */', hash: HASH_A });
    const layer = new BundleCacheLayer({ enablePolling: false });
    layer.registerManifestRelease(release(HASH_A));
    await layer.loadBundle(BUNDLE_URL);
    testState.downloads.set(BUNDLE_URL, { source: '/* version two */', hash: HASH_B });
    layer.registerManifestRelease(release(HASH_B));
    await layer.loadBundle(BUNDLE_URL);

    const outcome = await layer.rollback('remote');

    expect(outcome.status).toBe('rolled-back');
    expect(nativeCache.restart).toHaveBeenCalled();
    await expect(layer.loadBundle(BUNDLE_URL)).rejects.toMatchObject({
      reason: 'runtime-poisoned',
    });
  });

  it('rejects an invalid current hash before inspecting or rolling back corrupt cache', async () => {
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "v1";',
      hash: HASH_A,
    });
    const layer = new BundleCacheLayer({ enablePolling: false });
    layer.registerManifestRelease(release(HASH_A));
    await layer.loadBundle(BUNDLE_URL);
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "v2";',
      hash: HASH_B,
    });
    layer.registerManifestRelease(release(HASH_B));
    await layer.loadBundle(BUNDLE_URL);
    testState.hashes.set(layer.getLoadedBundles()[0].filePath, HASH_C);
    (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue =
      'sentinel';
    layer.registerManifestRelease({
      ...release(HASH_B),
      artifacts: [{ bundleUrl: BUNDLE_URL, expectedHash: undefined, kind: 'container' }],
    });

    await expect(layer.loadBundle(BUNDLE_URL)).rejects.toMatchObject({
      reason: 'missing-hash',
    });
    expect(nativeCache.restart).not.toHaveBeenCalled();
    expect(layer.getLoadedBundles()[0].bundleHash).toBe(HASH_B);
    expect(
      (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue
    ).toBe('sentinel');
  });

  it('smoke-validates every artifact before evaluating or activating a generation', async () => {
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "candidate";',
      hash: HASH_A,
    });
    testState.downloads.set(EXPOSED_URL, {
      source: 'function {',
      hash: HASH_B,
    });
    const layer = new BundleCacheLayer({ enablePolling: false });
    layer.registerManifestRelease({
      manifestId: 'remote',
      remoteName: 'remote',
      artifacts: [
        { bundleUrl: BUNDLE_URL, expectedHash: HASH_A, kind: 'container' },
        { bundleUrl: EXPOSED_URL, expectedHash: HASH_B, kind: 'exposed' },
      ],
    });

    await expect(layer.loadBundle(BUNDLE_URL)).rejects.toMatchObject({
      reason: 'evaluation-failure',
      outcome: { bundleUrl: EXPOSED_URL },
    });
    expect(layer.getLoadedBundles()).toEqual([]);
    expect(
      (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue
    ).toBeUndefined();
  });

  it('rehashes active bytes before execution and rolls back corrupted cache', async () => {
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "v1";',
      hash: HASH_A,
    });
    const layer = new BundleCacheLayer({ enablePolling: false });
    layer.registerManifestRelease(release(HASH_A));
    await layer.loadBundle(BUNDLE_URL);

    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "v2";',
      hash: HASH_B,
    });
    layer.registerManifestRelease(release(HASH_B));
    await layer.loadBundle(BUNDLE_URL);
    const activePath = layer.getLoadedBundles()[0].filePath;
    testState.hashes.set(activePath, HASH_C);

    await expect(layer.loadBundle(BUNDLE_URL)).rejects.toMatchObject({
      reason: 'corrupt-cache',
    });
    expect(layer.getLoadedBundles()[0].bundleHash).toBe(HASH_A);
    expect(nativeCache.restart).toHaveBeenCalled();
    expect(
      (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue
    ).toBe('v2');

    const restartedLayer = new BundleCacheLayer({ enablePolling: false });
    const result = await restartedLayer.loadBundle(BUNDLE_URL);
    expect(result.status).toBe('cache-hit');
    expect(
      (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue
    ).toBe('v1');
  });

  it('uses the persisted verified generation on an offline restart', async () => {
    testState.downloads.set(BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "offline";',
      hash: HASH_A,
    });
    const firstLayer = new BundleCacheLayer({ enablePolling: false });
    firstLayer.registerManifestRelease(release(HASH_A));
    await firstLayer.loadBundle(BUNDLE_URL);
    delete (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue;

    const restartedLayer = new BundleCacheLayer({ enablePolling: false });
    const result = await restartedLayer.loadBundle(BUNDLE_URL);

    expect(result.status).toBe('cache-hit');
    expect(
      (globalThis as typeof globalThis & { __mfeTestValue?: string }).__mfeTestValue
    ).toBe('offline');
  });

  it('serves a persisted manifest only when it describes the active generation', async () => {
    const manifestUrl = 'https://edge.example/mf-manifest.json';
    const manifest = {
      metaData: {
        publicPath: 'https://edge.example',
        buildInfo: { hash: HASH_A },
        remoteEntry: { name: 'app.bundle' },
      },
      exposes: [],
      shared: [],
    };
    const activeRelease = extractManifestRelease(
      manifest,
      manifestUrl,
      'remote',
      OFFLINE_BUNDLE_URL
    );
    testState.downloads.set(OFFLINE_BUNDLE_URL, {
      source: 'globalThis.__mfeTestValue = "offline-manifest";',
      hash: HASH_A,
    });
    const firstLayer = new BundleCacheLayer({ enablePolling: false });
    firstLayer.registerManifestRelease(activeRelease);
    await firstLayer.loadBundle(OFFLINE_BUNDLE_URL);

    const restartedLayer = new BundleCacheLayer({ enablePolling: false });
    const cached = await restartedLayer.getCachedManifest(manifestUrl, (value, url) =>
      extractManifestRelease(value as typeof manifest, url, 'remote')
    );
    const mismatched = await restartedLayer.getCachedManifest(manifestUrl, () => ({
      ...activeRelease,
      artifacts: [
        {
          bundleUrl: OFFLINE_BUNDLE_URL,
          expectedHash: HASH_B,
          kind: 'container',
        },
      ],
    }));

    expect(cached).toEqual(manifest);
    expect(mismatched).toBeNull();
  });

  it('serializes polling and cache clearing', async () => {
    let releaseDownload!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    nativeCache.downloadFile.mockImplementationOnce(async (url: string, path: string) => {
      await downloadGate;
      testState.files.set(path, 'candidate');
      testState.hashes.set(path, HASH_B);
      return { sha256: HASH_B, bytesWritten: 9 };
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = rs.fn(
      async () => ({ ok: true, json: async () => ({ version: 2 }) }) as Response
    );
    const layer = new BundleCacheLayer({ enablePolling: false });
    layer.registerManifestRelease(release(HASH_A));
    layer.registerManifestSource(
      'https://edge.example/mf-manifest.json',
      () => release(HASH_B),
      release(HASH_A)
    );

    const poll = layer.checkForUpdates();
    await Promise.resolve();
    const clear = layer.clearCache();
    releaseDownload();
    const pollResult = await poll;
    await clear;
    globalThis.fetch = originalFetch;

    expect(pollResult.outcomes[0].status).toBe('staged');
    expect(layer.getLoadedBundles()).toEqual([]);
    expect(
      Array.from(testState.files.keys()).some((path) => path.includes('/staging/'))
    ).toBe(false);
  });
});

describe('CacheManager Zephyr version of staged artifacts', () => {
  const bundleUrl =
    'https://demo-host-acme-ze.zephyrcloud.app/exposed/App.bundle?platform=ios';
  const versionedUrl =
    'https://alice-12-host-acme-ze.zephyrcloud.app/exposed/App.bundle?platform=ios';
  const versionInfo = {
    snapshot_id: 'alice-12.host.repo.acme',
    version_url: 'alice-12-host-acme-ze.zephyrcloud.app',
    published_at: 1700000000000,
  };
  const appRelease: ManifestRelease = {
    manifestId: 'remote',
    remoteName: 'remote',
    artifacts: [{ bundleUrl, expectedHash: HASH_A, kind: 'exposed' }],
  };

  beforeEach(() => {
    rs.clearAllMocks();
    testState.files.clear();
    testState.hashes.clear();
    testState.downloads.clear();
    globalThis.fetch = rs.fn(async () => Response.json(versionInfo));
  });

  async function activate(manager: CacheManager) {
    return (await manager.stageGeneration(appRelease)).status === 'staged'
      ? (await manager.activateStagedGeneration('remote')).status
      : 'not-staged';
  }

  async function activeVersion(manager: CacheManager) {
    return (await manager.getCachedBundle(bundleUrl))?.metadata.version;
  }

  it('downloads from the immutable version URL and records that version', async () => {
    testState.downloads.set(versionedUrl, { source: 'app', hash: HASH_A });
    const manager = new CacheManager();
    await manager.initialize();

    expect(await activate(manager)).toBe('activated');

    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://demo-host-acme-ze.zephyrcloud.app/__get_version_info__',
      expect.anything()
    );
    expect(nativeCache.downloadFile).toHaveBeenCalledTimes(1);
    expect(nativeCache.downloadFile).toHaveBeenCalledWith(
      versionedUrl,
      expect.stringContaining('/staging/')
    );
    const expected = {
      snapshotId: 'alice-12.host.repo.acme',
      versionUrl: 'alice-12-host-acme-ze.zephyrcloud.app',
      publishedAt: 1700000000000,
    };
    expect(await activeVersion(manager)).toEqual(expected);

    const restarted = new CacheManager();
    await restarted.initialize();
    expect(await activeVersion(restarted)).toEqual(expected);
  });

  it('falls back to the environment URL without a version when the versioned bytes differ', async () => {
    // The environment moved to a newer version after the manifest was read.
    testState.downloads.set(versionedUrl, { source: 'newer', hash: HASH_B });
    testState.downloads.set(bundleUrl, { source: 'app', hash: HASH_A });
    const manager = new CacheManager();
    await manager.initialize();

    expect(await activate(manager)).toBe('activated');

    expect(nativeCache.downloadFile.mock.calls.map(([url]) => url)).toEqual([
      versionedUrl,
      bundleUrl,
    ]);
    expect(await activeVersion(manager)).toBeUndefined();
  });

  it('fails the generation when neither URL serves the expected bytes', async () => {
    testState.downloads.set(versionedUrl, { source: 'newer', hash: HASH_B });
    testState.downloads.set(bundleUrl, { source: 'newer', hash: HASH_B });
    const manager = new CacheManager();
    await manager.initialize();

    const outcome = await manager.stageGeneration(appRelease);

    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toBe('hash-mismatch');
    expect(manager.getAllMetadata()).toEqual([]);
  });

  it('records no version when the host has no version info', async () => {
    globalThis.fetch = rs.fn(async () => new Response('not found', { status: 404 }));
    testState.downloads.set(bundleUrl, { source: 'app', hash: HASH_A });
    const manager = new CacheManager();
    await manager.initialize();

    expect(await activate(manager)).toBe('activated');

    expect(nativeCache.downloadFile).toHaveBeenCalledTimes(1);
    expect(nativeCache.downloadFile).toHaveBeenCalledWith(
      bundleUrl,
      expect.stringContaining('/staging/')
    );
    expect(await activeVersion(manager)).toBeUndefined();
  });
});

describe('CacheManager version refresh for unchanged artifacts', () => {
  const manifestUrl = 'https://demo-host-acme-ze.zephyrcloud.app/mf-manifest.json';
  const bundleUrl = 'https://demo-host-acme-ze.zephyrcloud.app/exposed/App.bundle';
  const v12 = {
    snapshot_id: 'alice-12.host.repo.acme',
    version_url: 'alice-12-host-acme-ze.zephyrcloud.app',
    published_at: 1700000000000,
  };
  const v13 = {
    snapshot_id: 'alice-13.host.repo.acme',
    version_url: 'alice-13-host-acme-ze.zephyrcloud.app',
    published_at: 1700000100000,
  };
  // Test manifests list their artifact hashes by path.
  const extractRelease = (manifest: unknown, url: string): ManifestRelease => {
    const base = url.replace(/\/[^/]*$/, '');
    const { hashes } = manifest as { hashes: Record<string, string> };
    return {
      manifestId: 'remote',
      remoteName: 'remote',
      artifacts: Object.entries(hashes).map(([path, hash]) => ({
        bundleUrl: `${base}/${path}`,
        expectedHash: hash,
        kind: 'exposed' as const,
      })),
    };
  };
  const appRelease = extractRelease(
    { hashes: { 'exposed/App.bundle': HASH_A } },
    manifestUrl
  );
  let current = v12;
  let versionedManifests: Record<string, Record<string, string>> = {};

  beforeEach(() => {
    rs.clearAllMocks();
    testState.files.clear();
    testState.hashes.clear();
    testState.downloads.clear();
    testState.downloads.set(
      'https://alice-12-host-acme-ze.zephyrcloud.app/exposed/App.bundle',
      { source: 'app', hash: HASH_A }
    );
    current = v12;
    versionedManifests = {};
    globalThis.fetch = rs.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/__get_version_info__')) return Response.json(current);
      const hashes = versionedManifests[url];
      return hashes
        ? Response.json({ hashes })
        : new Response('not found', { status: 404 });
    });
  });

  async function activeAtV12() {
    const manager = new CacheManager();
    await manager.initialize();
    await manager.stageGeneration(appRelease);
    await manager.activateStagedGeneration('remote');
    expect((await manager.getCachedBundle(bundleUrl))?.metadata.version?.snapshotId).toBe(
      'alice-12.host.repo.acme'
    );
    nativeCache.downloadFile.mockClear();
    return manager;
  }

  it('relabels an artifact a newer version serves byte-for-byte, without downloading it', async () => {
    const manager = await activeAtV12();
    current = v13;
    versionedManifests['https://alice-13-host-acme-ze.zephyrcloud.app/mf-manifest.json'] =
      { 'exposed/App.bundle': HASH_A };

    expect((await manager.stageGeneration(appRelease)).status).toBe('unchanged');
    const relabeled = await manager.refreshVersions(
      manifestUrl,
      appRelease,
      extractRelease
    );

    expect(relabeled).toHaveLength(1);
    expect(nativeCache.downloadFile).not.toHaveBeenCalled();
    expect((await manager.getCachedBundle(bundleUrl))?.metadata.version).toEqual({
      snapshotId: 'alice-13.host.repo.acme',
      versionUrl: 'alice-13-host-acme-ze.zephyrcloud.app',
      publishedAt: 1700000100000,
    });
    const restarted = new CacheManager();
    await restarted.initialize();
    expect(
      (await restarted.getCachedBundle(bundleUrl))?.metadata.version?.snapshotId
    ).toBe('alice-13.host.repo.acme');
  });

  it("keeps the old version when the new version's manifest lists different bytes", async () => {
    // The environment moved to v13 after the update check read the manifest, and v13
    // changed this artifact: the active file is not v13's.
    const manager = await activeAtV12();
    current = v13;
    versionedManifests['https://alice-13-host-acme-ze.zephyrcloud.app/mf-manifest.json'] =
      { 'exposed/App.bundle': HASH_B };

    const relabeled = await manager.refreshVersions(
      manifestUrl,
      appRelease,
      extractRelease
    );

    expect(relabeled).toEqual([]);
    expect((await manager.getCachedBundle(bundleUrl))?.metadata.version?.snapshotId).toBe(
      'alice-12.host.repo.acme'
    );
  });
});
