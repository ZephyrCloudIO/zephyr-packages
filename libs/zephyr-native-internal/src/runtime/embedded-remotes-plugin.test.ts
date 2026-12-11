import type { ModuleFederationRuntimePlugin } from '@module-federation/runtime';
import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { ZephyrNativeCacheRefs } from 'zephyr-edge-contract';

import type { EmbeddedRemoteRuntime } from '../lib/embed-remotes';
import {
  createEmbeddedRemotesPlugin,
  type RepackLoadHook,
} from './embedded-remotes-plugin';

type ErrorLoadRemoteArgs = Parameters<
  NonNullable<ModuleFederationRuntimePlugin['errorLoadRemote']>
>[0];
type LoadRemoteSnapshotArgs = Parameters<
  NonNullable<ModuleFederationRuntimePlugin['loadRemoteSnapshot']>
>[0];

const MANIFEST_URL = 'https://cdn.example/cart/mf-manifest.json';
const CARD_FILE = 'zephyr-remote-0123456789abcdef-Card.bundle';
const CONTAINER_FILE = 'zephyr-remote-fedcba9876543210-cart.container.js.bundle';
const CHUNK_FILE = 'zephyr-remote-00112233445566aa-src_Card.chunk.bundle';

const stored = new Map<string, string>();
let warn: ReturnType<typeof rs.spyOn>;

function metroRemote(): EmbeddedRemoteRuntime {
  return {
    name: 'cart',
    slug: 'cart',
    globalName: 'cart',
    manifestUrl: MANIFEST_URL,
    manifest: {
      metaData: {
        publicPath: 'auto',
        getPublicPath: 'return "x"',
        buildInfo: { hash: 'embedded-hash' },
        remoteEntry: { name: 'remoteEntry.bundle', path: '' },
      },
      exposes: [{ name: 'Card' }],
      shared: [],
    },
    files: {
      'remoteEntry.bundle': 'zephyr-remote-aa-remoteEntry.bundle',
      'exposed/Card.bundle': CARD_FILE,
    },
  };
}

function repackRemote(): EmbeddedRemoteRuntime {
  return {
    name: 'cart',
    slug: 'cart',
    globalName: 'cart',
    manifestUrl: MANIFEST_URL,
    manifest: { metaData: { publicPath: 'auto' }, exposes: [], shared: [] },
    files: {
      'cart.container.js.bundle': CONTAINER_FILE,
      'src_Card.chunk.bundle': CHUNK_FILE,
    },
  };
}

function installNativeCache(refs: ZephyrNativeCacheRefs): void {
  globalThis.__ZEPHYR__ = { version: 1, runtime: { nativeCache: { refs } } };
  globalThis.__FEDERATION__ = {
    __NATIVE__: { __CACHE__: async () => undefined },
  } as unknown as typeof globalThis.__FEDERATION__;
}

function envStorage(): ZephyrNativeCacheRefs['envStorage'] {
  return {
    getItem: async (key) => stored.get(key),
    setItem: async (key, value) => {
      stored.set(key, value);
    },
  };
}

function manifestFailure(): ErrorLoadRemoteArgs {
  return {
    id: MANIFEST_URL,
    error: new Error('Network request failed'),
    from: 'runtime',
    lifecycle: 'afterResolve',
    remote: { name: 'cart', entry: MANIFEST_URL },
  } as unknown as ErrorLoadRemoteArgs;
}

beforeEach(() => {
  rs.restoreAllMocks();
  globalThis.__ZEPHYR__ = undefined;
  globalThis.__FEDERATION__ = undefined as never;
  stored.clear();
  warn = rs.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('Metro', () => {
  it('returns the embedded manifest under the embedded origin', async () => {
    installNativeCache({ readBundledFile: async () => '', envStorage: envStorage() });
    const plugin = createEmbeddedRemotesPlugin([metroRemote()], { bundler: 'metro' });

    const manifest = (await plugin.errorLoadRemote?.(manifestFailure())) as {
      metaData: Record<string, unknown>;
    };

    expect(manifest.metaData['publicPath']).toBe('https://zephyr-embedded.invalid/cart/');
    expect('getPublicPath' in manifest.metaData).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      '[zephyr-embed] cart: network unavailable; using the copy embedded in the app'
    );
  });

  it('warns and leaves the failure alone without zephyr-native-cache', async () => {
    const plugin = createEmbeddedRemotesPlugin([metroRemote()], { bundler: 'metro' });

    expect(await plugin.errorLoadRemote?.(manifestFailure())).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('zephyr-native-cache is not registered')
    );
  });

  it('says so when the installed zephyr-native-cache cannot read embedded files', async () => {
    installNativeCache({ envStorage: envStorage() });
    const plugin = createEmbeddedRemotesPlugin([metroRemote()], { bundler: 'metro' });

    expect(await plugin.errorLoadRemote?.(manifestFailure())).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Update zephyr-native-cache and rebuild the app')
    );
  });

  it('matches the remote by manifest URL when the runtime passes no remote', async () => {
    installNativeCache({ readBundledFile: async () => '', envStorage: envStorage() });
    const plugin = createEmbeddedRemotesPlugin([metroRemote()], { bundler: 'metro' });
    // runtime-core before 2.5
    const args = { ...manifestFailure(), remote: undefined } as ErrorLoadRemoteArgs;

    expect(await plugin.errorLoadRemote?.(args)).toMatchObject({
      metaData: { publicPath: 'https://zephyr-embedded.invalid/cart/' },
    });
  });

  const persistedManifest = {
    metaData: {
      publicPath: 'https://cdn.example/cart/v2/',
      buildInfo: { hash: 'h2' },
      remoteEntry: { name: 'remoteEntry.bundle', path: '' },
    },
  };

  it('prefers the persisted manifest when all its bundles are cached', async () => {
    stored.set(`mf-manifest:${MANIFEST_URL}`, JSON.stringify(persistedManifest));
    const hasCachedManifest = rs.fn(async () => true);
    installNativeCache({
      readBundledFile: async () => '',
      envStorage: envStorage(),
      hasCachedManifest,
    });
    const plugin = createEmbeddedRemotesPlugin([metroRemote()], { bundler: 'metro' });

    expect(await plugin.errorLoadRemote?.(manifestFailure())).toEqual(persistedManifest);
    expect(hasCachedManifest).toHaveBeenCalledWith(MANIFEST_URL, persistedManifest);
  });

  it('uses the embedded copy when the persisted version is only partly cached', async () => {
    stored.set(`mf-manifest:${MANIFEST_URL}`, JSON.stringify(persistedManifest));
    installNativeCache({
      readBundledFile: async () => '',
      envStorage: envStorage(),
      hasCachedManifest: async () => false,
    });
    const plugin = createEmbeddedRemotesPlugin([metroRemote()], { bundler: 'metro' });

    expect(await plugin.errorLoadRemote?.(manifestFailure())).toMatchObject({
      metaData: { publicPath: 'https://zephyr-embedded.invalid/cart/' },
    });
  });

  it('persists manifests loaded from the network', async () => {
    installNativeCache({ envStorage: envStorage() });
    const plugin = createEmbeddedRemotesPlugin([metroRemote()], { bundler: 'metro' });
    const manifestJson = { metaData: { buildInfo: { hash: 'h3' } } };

    await plugin.loadRemoteSnapshot?.({
      from: 'manifest',
      manifestUrl: MANIFEST_URL,
      manifestJson,
      moduleInfo: { name: 'cart', entry: MANIFEST_URL },
    } as unknown as LoadRemoteSnapshotArgs);
    await Promise.resolve();

    expect(stored.get(`mf-manifest:${MANIFEST_URL}`)).toBe(JSON.stringify(manifestJson));
  });

  it('persists the manifest an update check fetched, for embedded remotes only', async () => {
    installNativeCache({ readBundledFile: async () => '', envStorage: envStorage() });
    const plugin = createEmbeddedRemotesPlugin([metroRemote()], { bundler: 'metro' });
    const embedded = globalThis.__ZEPHYR__?.runtime.embeddedRemotes;
    // The launch had no network: the embedded manifest answered, and is not persisted.
    await plugin.loadRemoteSnapshot?.({
      from: 'manifest',
      manifestUrl: MANIFEST_URL,
      manifestJson: await plugin.errorLoadRemote?.(manifestFailure()),
      moduleInfo: { name: 'cart', entry: MANIFEST_URL },
    } as unknown as LoadRemoteSnapshotArgs);
    await Promise.resolve();
    expect(stored.size).toBe(0);

    const polled = { metaData: { buildInfo: { hash: 'h4' } } };
    embedded?.persistManifest?.(MANIFEST_URL, polled);
    embedded?.persistManifest?.('https://cdn.example/other/mf-manifest.json', polled);
    await Promise.resolve();

    expect([...stored]).toEqual([
      [`mf-manifest:${MANIFEST_URL}`, JSON.stringify(polled)],
    ]);
  });

  it('evaluates embedded bundles and reports the load', async () => {
    const recordEmbeddedLoad = rs.fn();
    const readBundledFile = rs.fn(async () => 'globalThis.__EMBED_TEST__ = "card";');
    installNativeCache({ readBundledFile, recordEmbeddedLoad });
    createEmbeddedRemotesPlugin([metroRemote()], { bundler: 'metro' });
    const url =
      'https://zephyr-embedded.invalid/cart/exposed/Card.bundle?modulesOnly=true';

    const embedded = globalThis.__ZEPHYR__?.runtime.embeddedRemotes;
    expect(embedded?.owns(url)).toBe(true);
    await embedded?.load(url);

    expect(readBundledFile).toHaveBeenCalledWith(CARD_FILE);
    expect((globalThis as Record<string, unknown>)['__EMBED_TEST__']).toBe('card');
    expect(recordEmbeddedLoad).toHaveBeenCalledWith(url);
    Reflect.deleteProperty(globalThis, '__EMBED_TEST__');
  });

  it('keeps top-level vars of each bundle out of the global scope', async () => {
    const files: Record<string, string> = {
      [CARD_FILE]:
        "var __METRO_GLOBAL_PREFIX__ = 'cart'; globalThis.__readCart = () => __METRO_GLOBAL_PREFIX__;",
      'zephyr-remote-bb-remoteEntry.bundle':
        "var __METRO_GLOBAL_PREFIX__ = 'shop'; globalThis.__readShop = () => __METRO_GLOBAL_PREFIX__;",
    };
    installNativeCache({ readBundledFile: async (name) => files[name] });
    createEmbeddedRemotesPlugin(
      [
        metroRemote(),
        {
          ...metroRemote(),
          name: 'shop',
          slug: 'shop',
          manifestUrl: 'https://cdn.example/shop/mf-manifest.json',
          files: { 'remoteEntry.bundle': 'zephyr-remote-bb-remoteEntry.bundle' },
        },
      ],
      { bundler: 'metro' }
    );
    const embedded = globalThis.__ZEPHYR__?.runtime.embeddedRemotes;

    await embedded?.load('https://zephyr-embedded.invalid/cart/exposed/Card.bundle');
    await embedded?.load('https://zephyr-embedded.invalid/shop/remoteEntry.bundle');

    const scope = globalThis as Record<string, unknown>;
    expect((scope['__readCart'] as () => string)()).toBe('cart');
    expect((scope['__readShop'] as () => string)()).toBe('shop');
    expect('__METRO_GLOBAL_PREFIX__' in scope).toBe(false);
    Reflect.deleteProperty(globalThis, '__readCart');
    Reflect.deleteProperty(globalThis, '__readShop');
  });
});

describe('remotes of embedded remotes', () => {
  const NESTED_URL = 'https://cdn.example/recs/v3/mf-manifest.json';

  function nestedFailure(id: string, name: string): ErrorLoadRemoteArgs {
    return {
      ...manifestFailure(),
      id,
      remote: { name, entry: id },
    } as unknown as ErrorLoadRemoteArgs;
  }

  it('registers globally once, so the runtimes of embedded remotes fall back too', async () => {
    installNativeCache({ readBundledFile: async () => '', envStorage: envStorage() });
    const recs = {
      ...metroRemote(),
      name: 'recs',
      slug: 'recs',
      globalName: 'recs',
      manifestUrl: NESTED_URL,
    };
    const plugin = createEmbeddedRemotesPlugin([metroRemote(), recs], {
      bundler: 'metro',
      nested: true,
    });

    plugin.beforeInit?.({} as never);
    plugin.beforeInit?.({} as never);
    const globals = globalThis.__FEDERATION__.__GLOBAL_PLUGIN__ ?? [];
    expect(globals.map((global) => global.name)).toEqual([
      'zephyr-embedded-remotes-plugin',
    ]);

    // The request comes from the embedded `cart` runtime, which has only global plugins.
    expect(
      await globals[0]?.errorLoadRemote?.(nestedFailure(NESTED_URL, 'recs'))
    ).toMatchObject({
      metaData: { publicPath: 'https://zephyr-embedded.invalid/recs/' },
    });
  });

  it('stays out of other runtimes when only the host remotes are embedded', () => {
    installNativeCache({ readBundledFile: async () => '', envStorage: envStorage() });
    const plugin = createEmbeddedRemotesPlugin([metroRemote()], { bundler: 'metro' });

    plugin.beforeInit?.({} as never);

    expect(globalThis.__FEDERATION__.__GLOBAL_PLUGIN__).toBeUndefined();
  });

  it('keeps remotes that share a name at different levels apart', async () => {
    const readBundledFile = rs.fn(async (_name: string) => '');
    installNativeCache({ readBundledFile, envStorage: envStorage() });
    const deepCart = {
      ...metroRemote(),
      slug: 'cart~0a1b2c3d',
      manifestUrl: 'https://cdn.example/other-cart/mf-manifest.json',
      files: { 'exposed/Card.bundle': 'zephyr-remote-deep-Card.bundle' },
    };
    const plugin = createEmbeddedRemotesPlugin([metroRemote(), deepCart], {
      bundler: 'metro',
    });

    expect(
      await plugin.errorLoadRemote?.(nestedFailure(deepCart.manifestUrl, 'cart'))
    ).toMatchObject({
      metaData: { publicPath: 'https://zephyr-embedded.invalid/cart~0a1b2c3d/' },
    });
    await globalThis.__ZEPHYR__?.runtime.embeddedRemotes?.load(
      'https://zephyr-embedded.invalid/cart~0a1b2c3d/exposed/Card.bundle'
    );
    expect(readBundledFile).toHaveBeenCalledWith('zephyr-remote-deep-Card.bundle');

    // Neither URL matches and the name is ambiguous: no guess.
    expect(
      await plugin.errorLoadRemote?.(
        nestedFailure('https://cdn.example/moved/mf-manifest.json', 'cart')
      )
    ).toBeUndefined();
  });
});

describe('Re.Pack', () => {
  function setUp(): RepackLoadHook {
    let hook: RepackLoadHook | undefined;
    const plugin = createEmbeddedRemotesPlugin([repackRemote()], {
      bundler: 'repack',
      getScriptManager: () => ({ hooks: { load: (fn) => (hook = fn) } }),
    });
    plugin.beforeInit?.({} as never);
    if (!hook) throw new Error('load hook not installed');
    return hook;
  }

  const CONTAINER_URL = 'https://cdn.example/cart/cart.container.js.bundle';

  /** The container cannot load from the network: the remote switches to its embedded copy. */
  async function loadContainerOffline(hook: RepackLoadHook) {
    const script = { locator: { url: CONTAINER_URL, fetch: true } };
    const loadScript = rs.fn(async (scriptId?: string, _locator?: object) => {
      if (scriptId === undefined) throw new Error('offline');
    });
    await hook({ options: { scriptId: 'cart' }, script, loadScript });
    return { script, loadScript };
  }

  it('loads the embedded container when the network container fails', async () => {
    const { script, loadScript } = await loadContainerOffline(setUp());

    expect(loadScript).toHaveBeenCalledTimes(2);
    expect(loadScript.mock.calls[1]?.[1]).toMatchObject({
      url: `file:///${CONTAINER_FILE}`,
      absolute: false,
    });
    // Re.Pack caches the locator of fetched scripts only.
    expect(script.locator.fetch).toBe(false);
  });

  it('loads chunks locally once the remote is embedded', async () => {
    const hook = setUp();
    await loadContainerOffline(hook);
    const loadScript = rs.fn(async (_scriptId?: string, _locator?: object) => undefined);

    await hook({
      options: { scriptId: 'src_Card', caller: 'cart' },
      script: { locator: { url: 'https://cdn.example/cart/src_Card.chunk.bundle?x=1' } },
      loadScript,
    });

    expect(loadScript).toHaveBeenCalledTimes(1);
    expect(loadScript.mock.calls[0]?.[1]).toMatchObject({ url: `file:///${CHUNK_FILE}` });
  });

  it('refuses a chunk that is not embedded once the remote is embedded', async () => {
    const hook = setUp();
    await loadContainerOffline(hook);
    const loadScript = rs.fn(async () => undefined);

    await expect(
      hook({
        options: { scriptId: 'src_Lazy', caller: 'cart' },
        script: { locator: { url: 'https://cdn.example/cart/src_Lazy.chunk.bundle' } },
        loadScript,
      })
    ).rejects.toThrow('[zephyr-embed] cart: src_Lazy.chunk.bundle is not embedded');
    expect(loadScript).not.toHaveBeenCalled();
  });

  it('does not fall back for a chunk of a remote loaded from the network', async () => {
    const loadScript = rs.fn(async (_scriptId?: string, _locator?: object) => {
      throw new Error('offline');
    });

    await expect(
      setUp()({
        options: { scriptId: 'src_Card', caller: 'cart' },
        script: { locator: { url: 'https://cdn.example/cart/src_Card.chunk.bundle' } },
        loadScript,
      })
    ).rejects.toThrow('offline');
    expect(loadScript).toHaveBeenCalledTimes(1);
  });

  it('leaves the scripts of the host to Re.Pack', async () => {
    const loadScript = rs.fn(async (_scriptId?: string, _locator?: object) => undefined);

    await setUp()({
      options: { scriptId: 'src_Home', caller: 'main' },
      script: { locator: { url: 'https://cdn.example/host/src_Home.chunk.bundle' } },
      loadScript,
    });

    expect(loadScript.mock.calls).toEqual([[]]);
  });
});
