import type { ModuleFederationRuntimePlugin } from '@module-federation/runtime';
import type {
  NativeReleaseDescriptor,
  NativeRuntimeBinding,
  ZephyrNativeCacheRefs,
} from 'zephyr-edge-contract';
import type { EmbeddedRemoteRuntime } from '../lib/embed-remotes';

// Bundled from an absolute path in Metro. Keep all imports type-only.
export type NativeSelection = Pick<
  NativeReleaseDescriptor,
  'platform' | 'environmentId' | 'shellApplicationUid' | 'runtimeId'
> & {
  origin: string;
  remotes: Record<string, { applicationUid: string; requirementsDigest: string }>;
};

type RemoteSelection = Omit<NativeSelection, 'remotes'> &
  NativeSelection['remotes'][string];

type Manifest = {
  nativeRuntime: NativeRuntimeBinding;
  metaData: {
    globalName: string;
    remoteEntry: { name: string; path: string };
    buildInfo: { hash: string };
    publicPath: string;
    getPublicPath?: string;
  };
  remotes: unknown[];
  shared: Array<{ assets: { js: { sync: string[]; async: string[] } } }>;
  exposes: Array<{ name: string; hash: string; assets?: { js?: { async?: string[] } } }>;
};

const hash = /^[0-9a-f]{64}$/;

/** A remote is reusable across shells. Its bytes bind only its platform and requirements. */
export function executableFiles(
  value: unknown,
  target: Pick<NativeRuntimeBinding, 'platform' | 'requirementsDigest'>,
  globalName: string
) {
  const m = value as Manifest;
  if (
    m?.nativeRuntime?.schemaVersion !== 1 ||
    m.nativeRuntime.platform !== target.platform ||
    m.nativeRuntime.requirementsDigest !== target.requirementsDigest ||
    !hash.test(m.nativeRuntime.requirementsDigest) ||
    m.metaData.globalName !== globalName ||
    m.metaData.publicPath !== 'auto' ||
    m.metaData.getPublicPath ||
    !Array.isArray(m.remotes) ||
    m.remotes.length ||
    !Array.isArray(m.shared) ||
    m.shared.some((item) => item.assets.js.sync.length || item.assets.js.async.length) ||
    !Array.isArray(m.exposes) ||
    m.exposes.some((item) => item.assets?.js?.async?.length) ||
    !m.exposes.length
  ) {
    throw new Error('Incompatible native remote manifest');
  }
  const result = new Map<string, string>();
  function add(file: string, digest: string) {
    if (
      !/^(?:[\w@.-]+\/)*[\w@.-]+\.bundle$/.test(file) ||
      file.split('/').some((part) => part === '.' || part === '..') ||
      !hash.test(digest) ||
      result.has(file)
    )
      throw new Error('Invalid native bundle or digest');
    result.set(file, digest);
  }
  const entry = m.metaData.remoteEntry;
  add((entry.path ? entry.path + '/' : '') + entry.name, m.metaData.buildInfo.hash);
  for (const item of m.exposes) add('exposed/' + item.name + '.bundle', item.hash);
  return result;
}

function isSelection(d: NativeReleaseDescriptor, target: RemoteSelection) {
  return (
    d?.schemaVersion === 1 &&
    d.shellApplicationUid === target.shellApplicationUid &&
    d.runtimeId === target.runtimeId &&
    d.platform === target.platform &&
    hash.test(d.requirementsDigest) &&
    d.applicationUid === target.applicationUid &&
    d.environmentId === target.environmentId &&
    Number.isSafeInteger(d.revision) &&
    d.revision > 0 &&
    typeof d.snapshotId === 'string' &&
    d.snapshotId.length > 0 &&
    /^https:\/\/[a-z0-9.-]+\/mf-manifest\.json$/.test(d.manifestUrl) &&
    hash.test(d.manifestDigest)
  );
}

type Saved = {
  descriptor: NativeReleaseDescriptor;
  raw: string;
  phase: 'ready' | 'testing' | 'healthy';
};
type Slot = { index: number; saved: Saved };
type Bridge = NonNullable<ZephyrNativeCacheRefs['nativeSelection']>;

async function request(url: string, etag?: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'error',
      headers: etag ? { 'If-None-Match': etag } : {},
    });
    if (response.status === 404 || (response.status === 304 && etag)) return undefined;
    if (response.status !== 200 || (response.url && response.url !== url)) {
      throw new Error('No exact native selection');
    }
    return {
      raw: await response.text(),
      etag: response.headers.get('ETag') ?? undefined,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A second slot protects the healthy release during download, activation and crash
 * recovery.
 */
async function start(
  target: RemoteSelection,
  embedded: EmbeddedRemoteRuntime,
  refs: ZephyrNativeCacheRefs,
  bridge: Bridge
) {
  const storage = refs.envStorage!;
  const url =
    target.origin +
    '/.well-known/zephyr/native/v1/' +
    target.environmentId +
    '/' +
    target.platform +
    '/' +
    target.runtimeId +
    '/' +
    target.applicationUid +
    '.json';
  const namespace = await bridge.sha256(
    JSON.stringify([url, target.applicationUid, target.shellApplicationUid])
  );
  const key = (index: number, file = '') =>
    'native:' + namespace + ':' + index + ':' + file;
  const save = async ({ index, saved }: Slot) => {
    const value = JSON.stringify(saved);
    await storage.setItem(key(index), value);
    if ((await storage.getItem(key(index))) !== value)
      throw new Error('Native release was not persisted');
  };

  async function verifiedManifest({ descriptor, raw }: Saved): Promise<Manifest> {
    if (
      !isSelection(descriptor, target) ||
      (await bridge.sha256(raw)) !== descriptor.manifestDigest
    ) {
      throw new Error('Native release identity or manifest digest mismatch');
    }
    return JSON.parse(raw);
  }

  async function read(
    slot: Slot | undefined,
    file: string,
    digest: string
  ): Promise<string> {
    const text = slot
      ? await storage.getItem(key(slot.index, file))
      : await refs.readBundledFile!(embedded.files[file]);
    if (text == null || (await bridge.sha256(text)) !== digest)
      throw new Error('Unverified native bundle: ' + file);
    return text;
  }

  const slots: Slot[] = [];
  for (const index of [0, 1]) {
    try {
      const saved: Saved = JSON.parse((await storage.getItem(key(index))) ?? 'null');
      if (saved && isSelection(saved.descriptor, target)) slots.push({ index, saved });
    } catch {
      // The other slot and embedded copy remain usable after an interrupted write.
    }
  }
  slots.sort((a, b) => b.saved.descriptor.revision - a.saved.descriptor.revision);
  let latest = slots[0]?.saved.descriptor.revision ?? 0;
  let active: Slot | undefined;
  let manifest = embedded.manifest as Manifest;
  let assets = executableFiles(manifest, target, embedded.globalName);
  for (const slot of slots) {
    // A candidate which never reached confirmNativeRelease must not be tried in a loop.
    if (slot.saved.phase !== 'healthy' && slot.saved.phase !== 'ready') continue;
    try {
      const proposed = await verifiedManifest(slot.saved);
      const files = executableFiles(proposed, slot.saved.descriptor, embedded.globalName);
      for (const [file, digest] of files) await read(slot, file, digest);
      if (slot.saved.phase === 'ready') {
        slot.saved.phase = 'testing';
        await save(slot);
      }
      active = slot;
      manifest = proposed;
      assets = files;
      break;
    } catch {
      console.warn(
        '[Zephyr] Cannot activate native release',
        slot.saved.descriptor.revision
      );
    }
  }

  const base =
    'https://zephyr-native.invalid/' +
    namespace +
    '/' +
    (active?.saved.descriptor.revision ?? 0) +
    '/';
  const entry = base + 'mf-manifest.json';
  const json = JSON.stringify({
    ...manifest,
    metaData: { ...manifest.metaData, publicPath: base },
  });
  // Commit validators only after staging succeeds. A failed download must retry
  // the same descriptor, even if its ETag has not changed.
  let validator: string | undefined;
  let clearing = false;
  bridge.install({
    name: embedded.name,
    namespace,
    async poll() {
      if (clearing || active?.saved.phase === 'testing') return false;
      const response = await request(url, validator);
      if (!response) return false;
      const descriptor: NativeReleaseDescriptor = JSON.parse(response.raw);
      if (!isSelection(descriptor, target) || descriptor.revision < latest) return false;
      if (descriptor.revision === latest) {
        validator = response.etag;
        return false;
      }
      const body = await request(descriptor.manifestUrl);
      if (!body) throw new Error('Approved manifest is missing');
      const { raw } = body;
      const saved: Saved = { descriptor, raw, phase: 'ready' };
      const proposed = await verifiedManifest(saved);
      const files = executableFiles(proposed, descriptor, embedded.globalName);
      const index = active?.index === 0 ? 1 : 0;
      const root = descriptor.manifestUrl.slice(0, -'mf-manifest.json'.length);
      for (const [file, digest] of files) {
        if ((await bridge.download(root + file, key(index, file))) !== digest) {
          throw new Error('Native release asset failed verification: ' + file);
        }
      }
      if (clearing) return false;
      await save({ index, saved });
      latest = descriptor.revision;
      validator = response.etag;
      return true;
    },
    async confirm() {
      if (clearing || active?.saved.phase !== 'testing') return;
      const saved: Saved = { ...active.saved, phase: 'healthy' };
      await save({ index: active.index, saved });
      active.saved = saved;
    },
    async clear() {
      clearing = true;
      for (const index of [0, 1]) await storage.setItem(key(index), 'null');
    },
    async load(bundleUrl) {
      if (!bundleUrl.startsWith(base)) throw new Error('Unselected native bundle URL');
      const file = bundleUrl.slice(base.length).split(/[?#]/, 1)[0];
      const digest = assets.get(file);
      if (!digest) throw new Error('Unknown native bundle: ' + file);
      const source = await read(active, file, digest);
      // The hash is checked over the same string that will execute.
      Function(source).call(globalThis);
      if (!active) refs.recordEmbeddedLoad?.(bundleUrl);
    },
  });
  return { entry, json };
}

type RequestArgs = Parameters<
  NonNullable<ModuleFederationRuntimePlugin['beforeRequest']>
>[0];

function indexRemotes(
  remotes: RequestArgs['options']['remotes'],
  embedded: EmbeddedRemoteRuntime[]
) {
  const byName = new Map(embedded.map((item) => [item.name, item]));
  const index = new Map<
    string,
    { remote: (typeof remotes)[number]; copy: EmbeddedRemoteRuntime }
  >();
  for (const remote of remotes) {
    const name = remote.alias ?? remote.name;
    const copy = byName.get(name);
    if (!copy || !('entry' in remote) || remote.name !== copy.globalName) {
      throw new Error('No verified native remote for ' + name);
    }
    byName.delete(name);
    for (const key of new Set([name, remote.name])) {
      if (index.has(key)) throw new Error('Ambiguous native remote ' + key);
      index.set(key, { remote, copy });
    }
  }
  if (byName.size) throw new Error('Missing configured native remote');
  return index;
}

export function createNativeSelectionPlugin(
  target: NativeSelection,
  embedded: EmbeddedRemoteRuntime[]
): ModuleFederationRuntimePlugin {
  const { remotes, ...host } = target;
  const sessions = new Map<string, ReturnType<typeof start>>();
  const manifests = new Map<string, string>();
  let index: ReturnType<typeof indexRemotes> | undefined;
  return {
    name: 'zephyr-native-selection',
    async beforeRequest(args) {
      const refs = globalThis.__ZEPHYR__?.runtime?.nativeCache?.refs;
      if (
        !refs?.nativeSelection ||
        !refs.envStorage ||
        !refs.readBundledFile ||
        typeof (globalThis.__FEDERATION__ as { __NATIVE__?: { __CACHE__?: unknown } })
          ?.__NATIVE__?.__CACHE__ !== 'function'
      ) {
        throw new Error('Register zephyr-native-cache before loading a native release');
      }
      // Index host configuration once. Only the requested remote activates its slot.
      index ??= indexRemotes(args.options.remotes, embedded);
      const sep = args.id.indexOf(
        '/',
        args.id.startsWith('@') ? args.id.indexOf('/') + 1 : 0
      );
      const item = index.get(sep < 0 ? args.id : args.id.slice(0, sep));
      if (!item || !('entry' in item.remote))
        throw new Error('Unselected native remote ' + args.id);
      const { remote, copy } = item;
      let session = sessions.get(copy.name);
      if (!session) {
        session = start(
          { ...host, ...remotes[copy.name] },
          copy,
          refs,
          refs.nativeSelection
        );
        sessions.set(copy.name, session);
      }
      const selected = await session;
      manifests.set(selected.entry, selected.json);
      remote.entry = selected.entry;
      delete remote.type;
      return args;
    },
    async fetch(request) {
      const json = manifests.get(request);
      if (!json) throw new Error('Unselected native manifest');
      return new Response(json, {
        headers: { 'Content-Type': 'application/json' },
      });
    },
  };
}
