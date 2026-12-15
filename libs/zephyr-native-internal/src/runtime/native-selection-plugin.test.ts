import { createHash } from 'node:crypto';
import { afterEach, expect, it, rs } from '@rstest/core';
import type { ZephyrNativeCacheRefs } from 'zephyr-edge-contract';
import {
  createNativeSelectionPlugin,
  type NativeSelection,
} from './native-selection-plugin';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const selection: NativeSelection = {
  platform: 'ios',
  shellApplicationUid: 'shell.project.org',
  remotes: {
    app: { applicationUid: 'app.project.org', requirementsDigest: sha('requirements') },
  },
  origin: 'https://production-ios-ze.zephyrcloud.app',
  environmentId: 'ed3a109d-fac5-4e1d-9bf3-f3e5930e1e7b',
  runtimeId: 'v1-' + sha('shell'),
};
const disk = new Map<string, string>();
const container = 'var container = {};';
const bundle = (release: string) =>
  'globalThis.__TEST_RELEASE__ = ' + JSON.stringify(release);
const manifest = (release: string, target = selection) => ({
  name: 'app',
  nativeRuntime: {
    schemaVersion: 1,
    platform: target.platform,
    requirementsDigest: sha('requirements'),
  },
  metaData: {
    globalName: 'app',
    remoteEntry: { name: 'app.bundle', path: '' },
    buildInfo: { hash: sha(container) },
    publicPath: 'auto',
  },
  shared: [],
  remotes: [],
  exposes: [{ name: 'App', hash: sha(bundle(release)) }],
});
type Hooks = Parameters<
  NonNullable<ZephyrNativeCacheRefs['nativeSelection']>['install']
>[0];
const getRelease = () => (globalThis as { __TEST_RELEASE__?: string }).__TEST_RELEASE__;
const archive = new Map<string, string>();
const originalFetch = globalThis.fetch;
const federation = globalThis.__FEDERATION__;
const namespace = globalThis.__ZEPHYR__;

afterEach(() => {
  disk.clear();
  archive.clear();
  globalThis.fetch = originalFetch;
  globalThis.__FEDERATION__ = federation;
  globalThis.__ZEPHYR__ = namespace;
  delete (globalThis as { __TEST_RELEASE__?: string }).__TEST_RELEASE__;
});

function publish(revision: number, release: string, target = selection, override = {}) {
  const root = 'https://version-' + revision + '-ze.zephyrcloud.app/';
  const raw = JSON.stringify(manifest(release, target));
  const manifestUrl = root + 'mf-manifest.json';
  const descriptor = {
    schemaVersion: 1,
    ...target,
    ...target.remotes.app,
    ...override,
    revision,
    snapshotId: release,
    manifestUrl,
    manifestDigest: sha(raw),
  };
  archive.set(root + 'app.bundle', container);
  archive.set(root + 'exposed/App.bundle', bundle(release));
  const etag = '"selection-' + revision + '"';
  globalThis.fetch = rs.fn(async (url, init) => {
    if (
      url ===
      selection.origin +
        '/.well-known/zephyr/native/v1/ed3a109d-fac5-4e1d-9bf3-f3e5930e1e7b/ios/' +
        selection.runtimeId +
        '/app.project.org.json'
    )
      return init?.headers?.['If-None-Match'] === etag
        ? new Response(null, { status: 304 })
        : Response.json(descriptor, { headers: { ETag: etag } });
    if (url === manifestUrl) return new Response(raw);
    throw new Error('Unexpected request ' + url);
  });
  return root;
}

async function launch(target = selection) {
  const controls = new Map<string, Hooks>();
  const refs: ZephyrNativeCacheRefs = {
    envStorage: {
      getItem: async (key) => disk.get(key),
      setItem: async (key, value) => {
        disk.set(key, value);
      },
    },
    readBundledFile: async (name) => (name === 'entry' ? container : bundle('offline')),
    nativeSelection: {
      sha256: async (value) => sha(value),
      download: async (url, key) => {
        const data = archive.get(url);
        if (!data) throw new Error('Incomplete download');
        disk.set(key, data);
        return sha(data);
      },
      install: (control) => {
        controls.set(control.name, control);
      },
    },
  };
  globalThis.__ZEPHYR__ = { version: 1, runtime: { nativeCache: { refs } } };
  globalThis.__FEDERATION__ = { __NATIVE__: { __CACHE__: async () => {} } } as never;
  const copies = Object.keys(target.remotes).map((name) => ({
    name,
    slug: name,
    globalName: name,
    manifestUrl: 'https://original.example/' + name + '/mf-manifest.json',
    files: { 'app.bundle': 'entry', 'exposed/App.bundle': 'screen' },
    manifest: {
      ...manifest('offline', target),
      metaData: { ...manifest('offline', target).metaData, globalName: name },
    },
  }));
  const plugin = createNativeSelectionPlugin(target, copies);
  const remotes = copies.map((item) => ({ name: item.name, entry: item.manifestUrl }));
  async function activate(name: string) {
    await plugin.beforeRequest!({ id: name + '/App', options: { remotes } } as never);
    const remote = remotes.find((item) => item.name === name)!;
    const response = (await plugin.fetch!(remote.entry, {}, {} as never)) as Response;
    const current = await response.json();
    const control = controls.get(name)!;
    const url =
      current.metaData.publicPath + 'exposed/App.bundle?modulesOnly=true&runModule=false';
    const load = () => control.load(url);
    await load();
    return { ...control, loadApp: load, url };
  }
  return { ...(await activate('app')), activate, controls };
}

it('activates only requested remotes and keeps their code, health and revisions isolated', async () => {
  const host = {
    ...selection,
    remotes: {
      ...selection.remotes,
      cart: {
        applicationUid: 'cart.project.org',
        requirementsDigest: sha('requirements'),
      },
    },
  };
  const first = await launch(host);
  expect([...first.controls.keys()]).toEqual(['app']);
  const cart = await first.activate('cart');
  await expect(cart.load(first.url)).rejects.toThrow('Unselected');
  publish(1, 'changed checkout');
  expect(await first.poll()).toBe(true);
  const next = await launch(host);
  expect(getRelease()).toBe('changed checkout');
  await (await next.activate('cart')).confirm();
  expect(getRelease()).toBe('offline');
  await next.loadApp();
  expect(getRelease()).toBe('changed checkout');
  await launch(host);
  expect(getRelease()).toBe('offline');
  await expect(first.activate('unknown')).rejects.toThrow('Unselected');
});

it('requires the approved digest even when one remote manifest serves multiple hosts', async () => {
  const a = await launch();
  publish(1, 'shared', selection, { requirementsDigest: sha('foreign requirement') });
  await expect(a.poll()).rejects.toThrow('Incompatible');
  publish(1, 'shared', selection, { applicationUid: 'cart.project.org' });
  expect(await a.poll()).toBe(false);
  publish(1, 'shared', selection, { shellApplicationUid: 'other.project.org' });
  expect(await a.poll()).toBe(false);
  publish(1, 'shared');
  expect(await a.poll()).toBe(true);
  const other = {
    ...selection,
    shellApplicationUid: 'other.project.org',
    runtimeId: 'v1-' + sha('second shell'),
  };
  expect(manifest('shared', other)).toEqual(manifest('shared'));
  await launch(other);
  expect(getRelease()).toBe('offline');
});

it('keeps the whole selection pinned until restart and rolls back an unconfirmed release only for this shell', async () => {
  const initial = await launch();
  expect(getRelease()).toBe('offline');
  publish(1, 'healthy');
  expect(await initial.poll()).toBe(true);
  expect(await initial.poll()).toBe(false);
  expect(globalThis.fetch).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ headers: { 'If-None-Match': '"selection-1"' } })
  );
  await initial.loadApp();
  expect(getRelease()).toBe('offline');
  const working = await launch();
  expect(getRelease()).toBe('healthy');
  await working.confirm();
  publish(2, 'bad-start');
  expect(await working.poll()).toBe(true);
  await launch();
  expect(getRelease()).toBe('bad-start');
  const restored = await launch();
  expect(getRelease()).toBe('healthy');
  expect(await restored.poll()).toBe(false);
  await launch({ ...selection, runtimeId: 'v1-' + sha('new shell') });
  expect(getRelease()).toBe('offline');
  publish(3, 'fixed');
  expect(await restored.poll()).toBe(true);
  await launch();
  expect(getRelease()).toBe('fixed');
});

it('ignores stale edge reads and accepts an intentional rollback with a higher revision', async () => {
  const first = await launch();
  publish(2, 'new');
  expect(await first.poll()).toBe(true);
  const working = await launch();
  await working.confirm();
  publish(1, 'original');
  expect(await working.poll()).toBe(false);
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  const other = { ...selection, environmentId: '42171c88-026a-40d5-ba8a-46a319798fac' };
  publish(3, 'foreign', other);
  expect(await working.poll()).toBe(false);
  await launch(other);
  expect(getRelease()).toBe('offline');
  publish(3, 'original');
  expect(await working.poll()).toBe(true);
  await launch();
  expect(getRelease()).toBe('original');
});

it('rejects a foreign OS or runtime, partial downloads, and changed bytes at execution', async () => {
  const first = await launch();
  publish(1, 'wrong', { ...selection, platform: 'android' });
  expect(await first.poll()).toBe(false);
  publish(1, 'wrong', { ...selection, runtimeId: 'v1-' + sha('other') });
  expect(await first.poll()).toBe(false);
  const root = publish(1, 'candidate');
  archive.delete(root + 'exposed/App.bundle');
  await expect(first.poll()).rejects.toThrow('Incomplete download');
  // Partial downloads must not commit the validator. Retry in the same session.
  archive.set(root + 'exposed/App.bundle', bundle('candidate'));
  expect(await first.poll()).toBe(true);
  const staged = await launch();
  expect(getRelease()).toBe('candidate');
  const file = [...disk.keys()].find((k) => k.endsWith(':exposed/App.bundle'))!;
  disk.set(file, bundle('tampered'));
  await expect(staged.loadApp()).rejects.toThrow('Unverified native bundle');
  await expect(staged.load('https://other.example/app.bundle')).rejects.toThrow(
    'Unselected'
  );
  expect(getRelease()).toBe('candidate');
});
