import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';
import { Platform } from 'react-native';
import { setImmediate as settle } from 'node:timers/promises';

// In-memory device storage behind the native module.
const { files, nativeCache } = rs.hoisted(() => {
  const files = new Map<string, string>();
  return {
    files,
    nativeCache: {
      deleteFile: rs.fn(async (path: string) => {
        files.delete(path);
      }),
      downloadFile: rs.fn(),
      fileExists: rs.fn(async (path: string) => files.has(path)),
      getDocumentDirectory: rs.fn(async () => '/documents'),
      getFileSize: rs.fn(async (path: string) => files.get(path)?.length ?? 0),
      readFile: rs.fn(async (path: string) => files.get(path) ?? ''),
      writeFile: rs.fn(async (path: string, content: string) => {
        files.set(path, content);
      }),
      restart: rs.fn(),
    },
  };
});

rs.mock('../src/NativeMFECache', () => ({ default: nativeCache }));

import { BundleCacheLayer } from '../src/BundleCacheLayer';
import createRuntimePlugin, { extractBundleHashes } from '../src/runtime-plugin';
import { ensureZephyrNativeCacheRefs } from '../src/zephyr-global';
import type { CheckForUpdatesResult } from '../src/types';

const EDGE = 'https://edge.example';
const MANIFEST_URL = `${EDGE}/mf-manifest.json`;
const CONTAINER_URL = `${EDGE}/remote.container.bundle`;
const APP_PATH = `${EDGE}/exposed/App.bundle`;
const LODASH_PATH = `${EDGE}/shared/lodash.bundle`;

/** Split bundle URL as Metro 0.88 writes it into release bundles. */
const metro088 = (path: string, platform = 'android') =>
  `${EDGE}/${path}.bundle?platform=${platform}&modulesOnly=true&runModule=false`;
/** Split bundle URL as earlier Metro versions write it. */
const beforeMetro088 = (path: string) =>
  `${EDGE}/${path}.bundle?modulesOnly=true&runModule=false`;

describe('release split bundles across Metro versions', () => {
  const originalFetch = globalThis.fetch;
  const runningPlatform = Platform.OS;
  let published: { container: string; App: string; lodash: string };
  let offline: boolean;
  // Bundle paths downloaded, in order. The edge serves files and ignores the query.
  let downloads: string[];
  // Bundles evaluated, as `path@hash`.
  let evaluated: string[];
  // Downloads answered only once the test says so: bundle path → hold.
  let held: Map<string, { requested: () => void; response: Promise<void> }>;

  /** Hold the next download of `path` until the test releases or fails it. */
  function holdDownload(path: string) {
    const request = Promise.withResolvers<void>();
    const response = Promise.withResolvers<void>();
    held.set(path, { requested: request.resolve, response: response.promise });
    return { started: request.promise, release: response.resolve, fail: response.reject };
  }

  /** Settles once the next update check of `layer` has read the remote's manifest. */
  function manifestRead(layer: BundleCacheLayer): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    layer.registerManifestSource(MANIFEST_URL, (manifest, manifestUrl) => {
      resolve();
      return extractBundleHashes(manifest, manifestUrl);
    });
    return promise;
  }

  function manifest() {
    return {
      metaData: {
        publicPath: `${EDGE}/`,
        buildInfo: { hash: published.container },
        remoteEntry: { name: 'remote.container.bundle', path: '' },
      },
      exposes: [{ name: 'App', hash: published.App }],
      shared: [
        {
          name: 'lodash',
          hash: published.lodash,
          assets: { js: { sync: ['shared/lodash.js'] } },
        },
      ],
    };
  }

  function served(path: string): string | undefined {
    return {
      [CONTAINER_URL]: published.container,
      [`${EDGE}/exposed/App.bundle`]: published.App,
      [`${EDGE}/shared/lodash.bundle`]: published.lodash,
    }[path];
  }

  /** A JS session: resolving the remote runs the runtime plugin against its manifest. */
  function launch(): BundleCacheLayer {
    (globalThis as { __ZEPHYR__?: unknown }).__ZEPHYR__ = undefined;
    const layer = new BundleCacheLayer();
    ensureZephyrNativeCacheRefs().cacheLayer = layer;
    createRuntimePlugin().afterResolve?.({
      origin: {
        snapshotHandler: { manifestCache: new Map([[MANIFEST_URL, manifest()]]) },
      },
      remoteInfo: { entry: CONTAINER_URL },
      remote: { name: 'remote', entry: MANIFEST_URL },
    } as never);
    return layer;
  }

  beforeEach(() => {
    rs.clearAllMocks();
    files.clear();
    globalThis.__DEV__ = false;
    published = { container: 'container-v1', App: 'app-v1', lodash: 'lodash-v1' };
    offline = false;
    downloads = [];
    evaluated = [];
    held = new Map();
    Object.assign(globalThis, { __evaluatedBundles: evaluated });
    globalThis.fetch = rs.fn(async (input: string | URL | Request) => {
      if (offline) throw new TypeError('Network request failed');
      if (String(input) === MANIFEST_URL) return Response.json(manifest());
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;
    nativeCache.downloadFile.mockImplementation(async (url: string, dest: string) => {
      if (offline) throw new Error('offline');
      const path = url.replace(/[?#].*$/, '');
      // The edge answers with the bytes published when the request arrives.
      const hash = served(path);
      downloads.push(path);
      const hold = held.get(path);
      if (hold) {
        held.delete(path);
        hold.requested();
        await hold.response;
      }
      files.set(dest, `globalThis.__evaluatedBundles.push('${path}@${hash}');`);
      return { sha256: hash, bytesWritten: 1 };
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Platform.OS = runningPlatform;
    Reflect.deleteProperty(globalThis, '__evaluatedBundles');
  });

  describe('a load and an update check of one bundle at once', () => {
    it.each(['load', 'update check'])(
      'download it once when the %s starts first',
      async (first) => {
        Platform.OS = 'android';
        const layer = launch();
        await layer.loadBundle(CONTAINER_URL);
        const app = holdDownload(APP_PATH);

        let load: Promise<{ status: string }>;
        let poll: Promise<CheckForUpdatesResult>;
        if (first === 'load') {
          const read = manifestRead(layer);
          load = layer.loadBundle(metro088('exposed/App'));
          await app.started;
          // The manifest lists the bundle without the platform.
          poll = layer.checkForUpdates();
          await read;
        } else {
          poll = layer.checkForUpdates();
          await app.started;
          load = layer.loadBundle(metro088('exposed/App'));
        }
        await settle();
        app.release();

        expect(await load).toEqual({ status: 'downloaded' });
        expect(await poll).toEqual({ checked: 3, updated: 0, applied: false });
        expect(downloads).toEqual([CONTAINER_URL, APP_PATH, LODASH_PATH]);
        // Only the load evaluates it.
        expect(evaluated).toEqual([
          `${CONTAINER_URL}@container-v1`,
          `${APP_PATH}@app-v1`,
        ]);
      }
    );

    it('bounds a stalled version lookup when a cold load joins a prefetch', async () => {
      Platform.OS = 'android';
      const layer = launch();
      await layer.loadBundle(CONTAINER_URL);
      const respond = globalThis.fetch;
      const lookup = Promise.withResolvers<void>();
      globalThis.fetch = (input, init) => {
        if (!String(input).endsWith('/__get_version_info__')) return respond(input, init);
        globalThis.fetch = respond;
        const request = Promise.withResolvers<Response>();
        init?.signal?.addEventListener('abort', () =>
          request.reject(new Error('aborted'))
        );
        lookup.resolve();
        return request.promise;
      };

      rs.useFakeTimers();
      try {
        const poll = layer.checkForUpdates();
        await lookup.promise;
        const load = layer.loadBundle(metro088('exposed/App'));
        await rs.advanceTimersByTimeAsync(1_500);
        expect(evaluated).toContain(`${APP_PATH}@app-v1`);
        expect(await load).toEqual({ status: 'downloaded' });
        await poll;
        expect(downloads).toEqual([CONTAINER_URL, APP_PATH, LODASH_PATH]);
      } finally {
        rs.useRealTimers();
      }
    });

    it('fail together and the next load downloads again', async () => {
      Platform.OS = 'android';
      const layer = launch();
      await layer.loadBundle(CONTAINER_URL);
      const app = holdDownload(APP_PATH);
      const read = manifestRead(layer);
      const load = layer.loadBundle(metro088('exposed/App'));
      await app.started;
      const poll = layer.checkForUpdates();
      await read;
      await settle();
      app.fail(new Error('connection lost'));

      await expect(load).rejects.toThrow('connection lost');
      expect(await poll).toEqual({ checked: 3, updated: 0, applied: false });
      expect(evaluated).toEqual([`${CONTAINER_URL}@container-v1`]);

      expect(await layer.loadBundle(beforeMetro088('exposed/App'))).toEqual({
        status: 'downloaded',
      });
      expect(downloads).toEqual([CONTAINER_URL, APP_PATH, LODASH_PATH, APP_PATH]);
      expect(evaluated).toEqual([`${CONTAINER_URL}@container-v1`, `${APP_PATH}@app-v1`]);
    });

    it('keeps the new hash cached when a publish lands during the load', async () => {
      Platform.OS = 'android';
      const layer = launch();
      await layer.loadBundle(CONTAINER_URL);
      const app = holdDownload(APP_PATH);
      const load = layer.loadBundle(metro088('exposed/App'));
      await app.started;

      published = { ...published, App: 'app-v2' };
      const read = manifestRead(layer);
      const poll = layer.checkForUpdates();
      await read;
      await settle();
      app.release();

      expect(await load).toEqual({ status: 'downloaded' });
      expect(await poll).toEqual({ checked: 3, updated: 1, applied: false });
      expect(downloads).toEqual([CONTAINER_URL, APP_PATH, APP_PATH, LODASH_PATH]);
      // The load evaluates the bytes it verified, not the publish the check found.
      expect(evaluated).toEqual([`${CONTAINER_URL}@container-v1`, `${APP_PATH}@app-v1`]);

      offline = true;
      const next = launch();
      expect(await next.loadBundle(metro088('exposed/App'))).toEqual({
        status: 'cache-hit',
      });
      expect(evaluated.at(-1)).toBe(`${APP_PATH}@app-v2`);
    });
  });

  it.each([
    { metro: '0.88', platform: 'android', split: (path: string) => metro088(path) },
    { metro: '0.88', platform: 'ios', split: (path: string) => metro088(path, 'ios') },
    { metro: '0.87', platform: 'android', split: beforeMetro088 },
  ])(
    'downloads each Metro $metro split bundle once on $platform and reports its update',
    async ({ platform, split }) => {
      Platform.OS = platform;
      const layer = launch();
      const onUpdate = rs.fn();
      layer.events.on('update:available', onUpdate);

      expect(await layer.loadBundle(CONTAINER_URL)).toEqual({ status: 'downloaded' });
      expect(await layer.loadBundle(split('exposed/App'))).toEqual({
        status: 'downloaded',
      });

      // The poll prefetches only the lazy shared bundle, which then loads from disk.
      expect(await layer.checkForUpdates()).toEqual({
        checked: 3,
        updated: 0,
        applied: false,
      });
      expect(await layer.loadBundle(split('shared/lodash'))).toEqual({
        status: 'cache-hit',
      });
      expect(downloads).toEqual([
        CONTAINER_URL,
        `${EDGE}/exposed/App.bundle`,
        `${EDGE}/shared/lodash.bundle`,
      ]);

      // A publish that changes only the exposed bundle is an update of the loaded one.
      published = { ...published, App: 'app-v2' };
      expect((await layer.checkForUpdates()).updated).toBe(1);
      expect(onUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ oldHash: 'app-v1', newHash: 'app-v2' })
      );
      expect(layer.getStatus().pendingUpdates).toEqual(['exposed/App']);
      expect(downloads.slice(3)).toEqual([`${EDGE}/exposed/App.bundle`]);
    }
  );

  it("doesn't serve the running platform's bundle for another platform's URL", async () => {
    Platform.OS = 'android';
    const layer = launch();

    expect(await layer.loadBundle(metro088('exposed/App', 'ios'))).toEqual({
      status: 'skipped',
    });
    expect(downloads).toEqual([]);
  });

  it('starts offline from the bundles a Metro 0.88 launch loaded and a poll prefetched', async () => {
    Platform.OS = 'android';
    const first = launch();
    await first.loadBundle(CONTAINER_URL);
    await first.loadBundle(metro088('exposed/App'));
    await first.checkForUpdates();
    downloads = [];

    offline = true;
    const next = launch();

    // What the embedded-remotes runtime asks before reusing the persisted manifest.
    expect(
      await next.hasCachedBundles(extractBundleHashes(manifest(), MANIFEST_URL))
    ).toBe(true);
    for (const url of [
      CONTAINER_URL,
      metro088('exposed/App'),
      metro088('shared/lodash'),
    ]) {
      expect(await next.loadBundle(url)).toEqual({ status: 'cache-hit' });
    }
    expect(downloads).toEqual([]);
  });

  it('loads bundles an earlier version prefetched without the platform', async () => {
    Platform.OS = 'android';
    const now = Date.now();
    files.set(
      '/documents/mfe-bundles/cache-manifest.json',
      JSON.stringify({
        bundles: [
          {
            remoteName: 'exposed/App',
            bundleHash: 'app-v1',
            filePath: 'https_edge.example/exposed/App.app-v1.bundle',
            bundleUrl: beforeMetro088('exposed/App'),
            downloadedAt: now,
            lastUsedAt: now,
            status: 'active',
            retryCount: 0,
            lastRetryAt: null,
          },
        ],
      })
    );
    files.set('/documents/mfe-bundles/https_edge.example/exposed/App.app-v1.bundle', '');
    offline = true;

    const layer = launch();

    expect(await layer.loadBundle(metro088('exposed/App'))).toEqual({
      status: 'cache-hit',
    });
  });
});
