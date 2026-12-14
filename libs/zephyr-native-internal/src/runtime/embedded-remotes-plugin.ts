import type { ModuleFederationRuntimePlugin } from '@module-federation/runtime';
import type { ZephyrNativeCacheRefs, ZephyrRuntimeNamespace } from 'zephyr-edge-contract';
import type { EmbeddedRemoteRuntime } from '../lib/embed-remotes';

// The host bundles this file from an absolute path: it must import only types.

type ErrorLoadRemoteArgs = Parameters<
  NonNullable<ModuleFederationRuntimePlugin['errorLoadRemote']>
>[0];

type LoadRemoteSnapshotArgs = Parameters<
  NonNullable<ModuleFederationRuntimePlugin['loadRemoteSnapshot']>
>[0];

type BeforeInitArgs = Parameters<
  NonNullable<ModuleFederationRuntimePlugin['beforeInit']>
>[0];

type Locator = { url: string } & Record<string, unknown>;

/** Re.Pack ScriptManager `load` tap: it loads the script itself and returns true. */
export type RepackLoadHook = (args: {
  options: { scriptId: string; caller?: string };
  script: { locator: Locator };
  loadScript: (scriptId?: string, locator?: Record<string, unknown>) => Promise<void>;
}) => Promise<boolean>;

/** The part of Re.Pack's ScriptManager (5.1+) this plugin uses. */
export interface RepackScriptManager {
  hooks: { load(fn: RepackLoadHook): void };
}

export interface EmbeddedRemotesOptions {
  bundler: 'metro' | 'repack';
  /**
   * The app embeds remotes of remotes (`embedRemotes.depth` above 1): also answer the
   * runtimes of other remotes.
   */
  nested?: boolean;
  /** Re.Pack only: the app's `ScriptManager.shared`. */
  getScriptManager?: () => RepackScriptManager;
}

interface ManifestShape {
  metaData?: { publicPath?: unknown; getPublicPath?: unknown };
}

const ZEPHYR_GLOBAL_VERSION = 1 as const;
const EMBEDDED_ORIGIN = 'https://zephyr-embedded.invalid/';
const LOG_PREFIX = '[zephyr-embed]';
const PLUGIN_NAME = 'zephyr-embedded-remotes-plugin';
const MANIFEST_KEY_PREFIX = 'mf-manifest:';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Mirrors zephyr-native-cache's namespace setup so `runtime.nativeCache` is kept. */
function ensureRuntimeNamespace(): ZephyrRuntimeNamespace {
  if (!isRecord(globalThis.__ZEPHYR__)) {
    globalThis.__ZEPHYR__ = { version: ZEPHYR_GLOBAL_VERSION, runtime: {} };
  }
  const zephyrGlobal = globalThis.__ZEPHYR__;
  zephyrGlobal.version = ZEPHYR_GLOBAL_VERSION;
  if (!isRecord(zephyrGlobal.runtime)) {
    zephyrGlobal.runtime = {};
  }
  if (typeof window !== 'undefined') {
    window.__ZEPHYR__ = zephyrGlobal;
  }
  return zephyrGlobal.runtime;
}

/** Read on every call: native-cache `register()` may run after the plugin is created. */
function nativeCacheRefs(): ZephyrNativeCacheRefs | undefined {
  return globalThis.__ZEPHYR__?.runtime?.nativeCache?.refs;
}

function stripQuery(url: string): string {
  return url.replace(/[?#].*$/, '');
}

function basenameOf(url: string): string {
  const bare = stripQuery(url);
  return bare.slice(bare.lastIndexOf('/') + 1);
}

/**
 * Evaluates a Metro bundle in its own function scope, as zephyr-native-cache does for
 * cached bundles: the bundle's top-level `var`s (such as `__METRO_GLOBAL_PREFIX__`) stay
 * out of the global scope, where the next remote's bundle would overwrite them.
 * `Function` rather than a direct `eval`, which would stop the build from dropping unused
 * helpers.
 */
function evaluateBundle(source: string): void {
  // eslint-disable-next-line no-new-func
  Function(source).call(globalThis);
}

function warnEmbedded(name: string): void {
  console.warn(
    `${LOG_PREFIX} ${name}: network unavailable; using the copy embedded in the app`
  );
}

/**
 * MF runtime plugin that serves the remotes embedded in the app (`embedRemotes`) when
 * neither the cache nor the network can. Metro: a failed manifest load falls back to the
 * last manifest loaded online when its bundles are cached, then to the embedded manifest,
 * whose bundle URLs zephyr-native-cache hands to `__ZEPHYR__.runtime.embeddedRemotes`.
 * Re.Pack: a ScriptManager `load` hook loads the embedded files once a remote falls
 * back.
 *
 * With `nested` it registers itself globally, so remotes that embedded remotes load fall
 * back too: their requests go through the runtime of the remote that declares them.
 */
export function createEmbeddedRemotesPlugin(
  remotes: EmbeddedRemoteRuntime[],
  options: EmbeddedRemotesOptions
): ModuleFederationRuntimePlugin {
  const bySlug = new Map(remotes.map((remote) => [remote.slug, remote]));
  /** Remotes now served from the embedded copy. */
  const embeddedMode = new Set<EmbeddedRemoteRuntime>();
  /** Manifest URLs answered from a fallback; they are not persisted. */
  const recovered = new Set<string>();
  /** Manifest URLs of the embedded remotes this session resolved. */
  const manifestUrls = new Set<string>();
  let hookInstalled = false;

  /** Keeps the manifest for the next launch that cannot reach the network. */
  function persistManifest(manifestUrl: string, manifest: unknown): void {
    const storage = nativeCacheRefs()?.envStorage;
    if (typeof storage?.setItem !== 'function') return;
    storage
      .setItem(`${MANIFEST_KEY_PREFIX}${manifestUrl}`, JSON.stringify(manifest))
      .catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`${LOG_PREFIX} ${manifestUrl}: cannot persist manifest: ${reason}`);
      });
  }

  /**
   * The embedded remote a request is for: by manifest URL, else by name when exactly one
   * embedded remote has it (a runtime-core before 2.5 that passes no URL, or a remote
   * override that changed the URL).
   */
  function findRemote(
    manifestUrl: unknown,
    name: unknown
  ): EmbeddedRemoteRuntime | undefined {
    const byUrl = remotes.find((remote) => remote.manifestUrl === manifestUrl);
    if (byUrl || typeof name !== 'string') return byUrl;
    const byName = remotes.filter(
      (remote) => remote.name === name || remote.globalName === name
    );
    return byName.length === 1 ? byName[0] : undefined;
  }

  ensureRuntimeNamespace().embeddedRemotes = {
    owns: (bundleUrl) => bundleUrl.startsWith(EMBEDDED_ORIGIN),
    async load(bundleUrl) {
      const remainder = stripQuery(bundleUrl.slice(EMBEDDED_ORIGIN.length));
      const slash = remainder.indexOf('/');
      const slug = decodeURIComponent(slash < 0 ? remainder : remainder.slice(0, slash));
      const relativePath = slash < 0 ? '' : remainder.slice(slash + 1);
      const remote = bySlug.get(slug);
      const name = remote?.name ?? slug;
      const flat = remote?.files[relativePath];
      if (flat === undefined) {
        throw new Error(
          `${LOG_PREFIX} ${name}: ${relativePath} is not embedded in the app`
        );
      }
      const refs = nativeCacheRefs();
      const text = await refs?.readBundledFile?.(flat);
      if (text === undefined) {
        throw new Error(`${LOG_PREFIX} ${name}: ${flat} is missing from the app binary`);
      }
      evaluateBundle(text);
      refs?.recordEmbeddedLoad?.(bundleUrl);
    },
    persistManifest(manifestUrl, manifest) {
      if (manifestUrls.has(manifestUrl)) persistManifest(manifestUrl, manifest);
    },
  };

  function embeddedManifest(remote: EmbeddedRemoteRuntime, manifestUrl: string): unknown {
    const copy = JSON.parse(JSON.stringify(remote.manifest)) as ManifestShape;
    if (options.bundler === 'metro' && copy.metaData) {
      copy.metaData.publicPath = `${EMBEDDED_ORIGIN}${encodeURIComponent(remote.slug)}/`;
      delete copy.metaData.getPublicPath;
    }
    recovered.add(manifestUrl);
    embeddedMode.add(remote);
    warnEmbedded(remote.name);
    return copy;
  }

  async function metroFallback(
    remote: EmbeddedRemoteRuntime,
    manifestUrl: string
  ): Promise<unknown> {
    const refs = nativeCacheRefs();
    const federationNative = (
      globalThis.__FEDERATION__ as { __NATIVE__?: { __CACHE__?: unknown } } | undefined
    )?.__NATIVE__;
    const registered = typeof federationNative?.__CACHE__ === 'function';
    if (typeof refs?.readBundledFile !== 'function' || !registered) {
      console.warn(
        registered
          ? `${LOG_PREFIX} ${remote.name}: the installed zephyr-native-cache cannot read files embedded in the app. Update zephyr-native-cache and rebuild the app.`
          : `${LOG_PREFIX} ${remote.name}: zephyr-native-cache is not registered, so the copy embedded in the app cannot load. Install zephyr-native-cache and call ZephyrNativeCache.register() at startup.`
      );
      return undefined;
    }

    let persisted: ManifestShape | undefined;
    try {
      const raw = await refs.envStorage?.getItem(`${MANIFEST_KEY_PREFIX}${manifestUrl}`);
      const parsed: unknown = raw === undefined ? undefined : JSON.parse(raw);
      persisted = isRecord(parsed) ? (parsed as ManifestShape) : undefined;
    } catch {
      persisted = undefined;
    }
    // A version with some bundles missing from the cache would fail on those: the
    // embedded copy is complete.
    if (
      persisted &&
      (await refs.hasCachedManifest?.(manifestUrl, persisted).catch(() => false))
    ) {
      recovered.add(manifestUrl);
      console.warn(
        `${LOG_PREFIX} ${remote.name}: network unavailable; using the cached version`
      );
      return persisted;
    }
    return embeddedManifest(remote, manifestUrl);
  }

  function installRepackHook(): void {
    if (hookInstalled) return;
    hookInstalled = true;
    let scriptManager: RepackScriptManager | undefined;
    try {
      scriptManager = options.getScriptManager?.();
    } catch {
      scriptManager = undefined;
    }
    if (typeof scriptManager?.hooks?.load !== 'function') {
      console.warn(
        `${LOG_PREFIX} Re.Pack ScriptManager hooks are unavailable (Re.Pack 5.1+ required); embedded remotes are disabled`
      );
      return;
    }

    // Re.Pack skips its default loader whenever a `load` tap exists: always load.
    scriptManager.hooks.load(async ({ options: load, script, loadScript }) => {
      const remote = remotes.find((candidate) =>
        load.caller === undefined
          ? load.scriptId === candidate.globalName
          : load.caller === candidate.name || load.caller === candidate.globalName
      );
      const basename = basenameOf(script.locator.url);
      const flat =
        remote &&
        Object.entries(remote.files).find(
          ([relativePath]) => basenameOf(relativePath) === basename
        )?.[1];
      if (!remote || flat === undefined) {
        // A remote on its embedded copy takes no file from the network: versions would mix.
        if (remote && embeddedMode.has(remote)) {
          throw new Error(
            `${LOG_PREFIX} ${remote.name}: ${basename} is not embedded in the app`
          );
        }
        await loadScript();
        return true;
      }

      const local = {
        ...script.locator,
        url: `file:///${flat}`,
        absolute: false,
        query: undefined,
        headers: undefined,
        body: undefined,
      };
      if (!embeddedMode.has(remote)) {
        try {
          await loadScript();
          return true;
        } catch (error) {
          // Only a container switches a remote to its embedded copy: a chunk of a remote
          // loaded from the network must not mix in embedded files.
          if (load.caller !== undefined) throw error;
          embeddedMode.add(remote);
          warnEmbedded(remote.name);
        }
      }
      await loadScript(load.scriptId, local);
      // Re.Pack caches the locator of a script it fetched. This one was not fetched: with
      // the cache entry, the next launch would skip the download and find no file.
      script.locator['fetch'] = false;
      nativeCacheRefs()?.recordEmbeddedLoad?.(script.locator.url);
      return true;
    });
  }

  const plugin: ModuleFederationRuntimePlugin = {
    name: PLUGIN_NAME,
    async errorLoadRemote(args: ErrorLoadRemoteArgs) {
      if (
        args.lifecycle !== 'afterResolve' ||
        args.from !== 'runtime' ||
        typeof args.id !== 'string'
      ) {
        return undefined;
      }
      // runtime-core before 2.5 does not pass `remote` here; `id` is the manifest URL.
      const remote = findRemote(args.id, args.remote?.name);
      if (!remote) return undefined;
      return options.bundler === 'metro'
        ? metroFallback(remote, args.id)
        : embeddedManifest(remote, args.id);
    },
  };

  if (options.bundler === 'metro') {
    plugin.loadRemoteSnapshot = (args: LoadRemoteSnapshotArgs) => {
      const url = args.manifestUrl;
      if (
        args.from === 'manifest' &&
        url !== undefined &&
        findRemote(url, args.moduleInfo.name)
      ) {
        manifestUrls.add(url);
        // A manifest answered from a fallback is not what the network serves.
        if (!recovered.has(url)) persistManifest(url, args.manifestJson);
      }
      return args;
    };
  }

  plugin.beforeInit = (args: BeforeInitArgs) => {
    // Remotes embedded remotes load are requested by those remotes' own runtimes. Only
    // with `nested`: before runtime-core 2.5 the last `errorLoadRemote` plugin decides
    // the result, so a global copy replaces the fallback a remote sets for itself.
    const federation = globalThis.__FEDERATION__;
    if (options.nested && federation) {
      federation.__GLOBAL_PLUGIN__ ??= [];
      if (!federation.__GLOBAL_PLUGIN__.some((global) => global.name === PLUGIN_NAME)) {
        const { errorLoadRemote, loadRemoteSnapshot } = plugin;
        federation.__GLOBAL_PLUGIN__.push({
          name: PLUGIN_NAME,
          errorLoadRemote,
          ...(loadRemoteSnapshot ? { loadRemoteSnapshot } : {}),
        });
      }
    }
    if (options.bundler === 'repack') installRepackHook();
    return args;
  };

  return plugin;
}
