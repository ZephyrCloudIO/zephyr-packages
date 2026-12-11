import { afterAll, beforeAll, beforeEach, describe, expect, it, rs } from '@rstest/core';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as actualAgent from 'zephyr-agent' with { rstest: 'importActual' };
import type { ZeResolvedDependency } from 'zephyr-agent';

const mocks = rs.hoisted(() => ({ logFn: rs.fn() }));

rs.mock('zephyr-agent', () => ({ ...actualAgent, logFn: mocks.logFn }));

import { downloadEmbeddedRemotes, writeEmbeddedRemoteFiles } from './embed-remotes';

type Route = { status?: number; body: string };

const routes = new Map<string, Route>();
const hits: string[] = [];
let server: http.Server;
let origin = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const requestPath = req.url ?? '';
    hits.push(requestPath);
    const route = routes.get(requestPath);
    res.statusCode = route ? (route.status ?? 200) : 404;
    res.end(route?.body ?? '');
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
});

beforeEach(() => {
  routes.clear();
  hits.length = 0;
  mocks.logFn.mockReset();
});

function warnings(): string[] {
  return mocks.logFn.mock.calls
    .filter(([level]) => level === 'warn')
    .map(([, message]) => String(message));
}

function dependency(name: string, manifestPath?: string): ZeResolvedDependency {
  return {
    name,
    version: 'latest',
    application_uid: `${name}.p.o`,
    default_url: `${origin}/${name}/`,
    remote_entry_url: `${name}@${origin}/${name}/remoteEntry.bundle`,
    manifest_url: manifestPath ? `${origin}${manifestPath}` : undefined,
    library_type: 'var',
  };
}

/**
 * Serves a Metro remote under `/<dir>/`. `remotes` are the remotes it declares, as
 * `[name, dir]`; Metro lists each URL in `federationContainerName`.
 */
function serveMetroRemote(
  name: string,
  remotes: ReadonlyArray<readonly [string, string]> = [],
  dir = name
): void {
  routes.set(`/${dir}/mf-manifest.json`, {
    body: JSON.stringify({
      name,
      metaData: {
        publicPath: 'auto',
        remoteEntry: { name: 'remoteEntry.bundle', path: '' },
      },
      exposes: [{ name: 'Card' }],
      shared: [{ assets: { js: { sync: ['shared/lodash.js'] } } }],
      remotes: remotes.map(([remoteName, remoteDir]) => ({
        federationContainerName: `${remoteName}@${origin}/${remoteDir}/mf-manifest.json`,
        moduleName: remoteName,
        alias: remoteName,
        entry: '*',
      })),
    }),
  });
  routes.set(`/${dir}/remoteEntry.bundle`, { body: `container ${dir}` });
  routes.set(`/${dir}/exposed/Card.bundle`, { body: 'card' });
  routes.set(`/${dir}/shared/lodash.bundle`, { body: 'lodash' });
}

function manifestHits(dir: string): number {
  return hits.filter((hit) => hit === `/${dir}/mf-manifest.json`).length;
}

describe('downloadEmbeddedRemotes with depth', () => {
  function embed(declared: string[], depth: number, exclude: string[] = []) {
    return downloadEmbeddedRemotes({
      declared,
      resolved: declared.map((name) => dependency(name, `/${name}/mf-manifest.json`)),
      exclude,
      depth,
      bundler: 'metro',
    });
  }

  it('embeds the remotes of embedded remotes up to the depth', async () => {
    serveMetroRemote('cart', [['recs', 'recs']]);
    serveMetroRemote('recs', [['reviews', 'reviews']]);
    serveMetroRemote('reviews');

    expect((await embed(['cart'], 1)).map((remote) => remote.runtime.name)).toEqual([
      'cart',
    ]);
    expect(manifestHits('recs')).toBe(0);

    const remotes = await embed(['cart'], 3);
    expect(remotes.map((remote) => remote.runtime.name)).toEqual([
      'cart',
      'recs',
      'reviews',
    ]);
    expect(remotes[1]?.runtime.manifestUrl).toBe(`${origin}/recs/mf-manifest.json`);
  });

  it('embeds each remote once through cycles and shared remotes', async () => {
    serveMetroRemote('cart', [
      ['shop', 'shop'],
      ['lodash', 'lodash'],
    ]);
    serveMetroRemote('shop', [
      ['cart', 'cart'],
      ['lodash', 'lodash'],
    ]);
    serveMetroRemote('lodash');

    const remotes = await embed(['cart'], 4);

    expect(remotes.map((remote) => remote.runtime.name)).toEqual([
      'cart',
      'shop',
      'lodash',
    ]);
    expect([manifestHits('cart'), manifestHits('shop'), manifestHits('lodash')]).toEqual([
      1, 1, 1,
    ]);
  });

  it('skips a deeper remote that cannot be embedded, and one that is excluded', async () => {
    serveMetroRemote('cart', [
      ['broken', 'broken'],
      ['analytics', 'analytics'],
    ]);
    serveMetroRemote('analytics');

    const remotes = await embed(['cart'], 2, ['analytics']);

    expect(remotes.map((remote) => remote.runtime.name)).toEqual(['cart']);
    expect(manifestHits('broken')).toBe(1);
    expect(manifestHits('analytics')).toBe(0);
  });

  it('reads the remotes an Rspack manifest lists, one entry per consumed module', async () => {
    const repackManifest = (name: string, remotes: unknown[]): Route => ({
      body: JSON.stringify({
        name,
        metaData: {
          publicPath: 'auto',
          remoteEntry: { name: `${name}.container.js.bundle`, path: '' },
        },
        exposes: [],
        shared: [],
        remotes,
      }),
    });
    const recs = {
      federationContainerName: 'recs',
      alias: 'recs',
      entry: `${origin}/recs/recs.container.js.bundle`,
    };
    routes.set(
      '/host/mf-manifest.json',
      repackManifest('host', [
        { ...recs, moduleName: 'Carousel' },
        { ...recs, moduleName: 'Badge' },
        // Declared by version, without a URL: it cannot be embedded.
        { federationContainerName: 'legacy', alias: 'legacy', moduleName: 'Widget' },
      ])
    );
    routes.set('/host/host.container.js.bundle', { body: 'host' });
    routes.set('/recs/mf-manifest.json', repackManifest('recs', []));
    routes.set('/recs/recs.container.js.bundle', { body: 'recs' });

    const remotes = await downloadEmbeddedRemotes({
      declared: ['host'],
      resolved: [dependency('host')],
      exclude: [],
      depth: 2,
      bundler: 'repack',
    });

    expect(remotes.map((remote) => remote.runtime.name)).toEqual(['host', 'recs']);
    expect(remotes[1]?.runtime.manifestUrl).toBe(`${origin}/recs/mf-manifest.json`);
    expect(manifestHits('recs')).toBe(1);
  });

  it('warns once about a deeper remote listed without a URL, unless it is excluded', async () => {
    serveMetroRemote('cart');
    const manifest = JSON.parse(routes.get('/cart/mf-manifest.json')?.body ?? '{}');
    // Two modules of `legacy` are consumed; neither entry carries a URL.
    manifest.remotes = ['Widget', 'Badge'].map((moduleName) => ({
      federationContainerName: 'legacy',
      alias: 'legacy',
      moduleName,
      entry: '*',
    }));
    routes.set('/cart/mf-manifest.json', { body: JSON.stringify(manifest) });

    await embed(['cart'], 2);
    expect(warnings()).toEqual([
      expect.stringContaining('"legacy" (a remote of "cart")'),
    ]);

    mocks.logFn.mockReset();
    await embed(['cart'], 2, ['legacy']);
    expect(warnings()).toEqual([]);
  });

  it('keeps remotes that share a name at different levels apart', async () => {
    serveMetroRemote('cart', [['cart', 'legacy-cart']]);
    serveMetroRemote('cart', [], 'legacy-cart');

    const [outer, inner] = await embed(['cart'], 2);

    expect(outer?.runtime.slug).toMatch(/^cart~[0-9a-f]{8}$/);
    expect(inner?.runtime.slug).toMatch(/^cart~[0-9a-f]{8}$/);
    expect(outer?.runtime.slug).not.toBe(inner?.runtime.slug);
    expect(outer?.runtime.files['remoteEntry.bundle']).not.toBe(
      inner?.runtime.files['remoteEntry.bundle']
    );
    expect(inner?.files.map((file) => file.content.toString())).toContain(
      'container legacy-cart'
    );
  });
});

describe('downloadEmbeddedRemotes', () => {
  it('downloads the Metro container, exposes, and shared bundles', async () => {
    serveMetroRemote('cart');

    const [remote] = await downloadEmbeddedRemotes({
      declared: ['cart'],
      resolved: [dependency('cart', '/cart/mf-manifest.json')],
      exclude: [],
      depth: 1,
      bundler: 'metro',
    });

    expect(Object.keys(remote?.runtime.files ?? {}).sort()).toEqual([
      'exposed/Card.bundle',
      'remoteEntry.bundle',
      'shared/lodash.bundle',
    ]);
    for (const fileName of Object.values(remote?.runtime.files ?? {})) {
      expect(fileName).toMatch(/^zephyr-remote-[0-9a-f]{16}-/);
    }
    const contents = Object.fromEntries(
      (remote?.files ?? []).map(({ fileName, content }) => [fileName, content.toString()])
    );
    expect(contents[remote?.runtime.files['exposed/Card.bundle'] ?? '']).toBe('card');
    expect(remote?.runtime.manifestUrl).toBe(`${origin}/cart/mf-manifest.json`);
  });

  it('names the remote and the HTTP status when a file is missing', async () => {
    serveMetroRemote('cart');
    routes.delete('/cart/exposed/Card.bundle');

    const download = downloadEmbeddedRemotes({
      declared: ['cart'],
      resolved: [dependency('cart', '/cart/mf-manifest.json')],
      exclude: [],
      depth: 1,
      bundler: 'metro',
    });

    await expect(download).rejects.toThrow(/remote "cart".*HTTP 404/);
  });

  it('fails for a declared remote that did not resolve', async () => {
    await expect(
      downloadEmbeddedRemotes({
        declared: ['cart'],
        resolved: [],
        exclude: [],
        depth: 1,
        bundler: 'metro',
      })
    ).rejects.toThrow(/remote "cart" did not resolve/);
  });

  it('does not request excluded remotes', async () => {
    serveMetroRemote('cart');
    serveMetroRemote('analytics');

    const remotes = await downloadEmbeddedRemotes({
      declared: ['cart', 'analytics'],
      resolved: [
        dependency('cart', '/cart/mf-manifest.json'),
        dependency('analytics', '/analytics/mf-manifest.json'),
      ],
      exclude: ['analytics'],
      depth: 1,
      bundler: 'metro',
    });

    expect(remotes.map((remote) => remote.runtime.name)).toEqual(['cart']);
    expect(hits.some((hit) => hit.startsWith('/analytics/'))).toBe(false);
  });

  it('rejects Re.Pack files that share a basename', async () => {
    routes.set('/mini/mf-manifest.json', {
      body: JSON.stringify({
        metaData: {
          publicPath: 'auto',
          remoteEntry: { name: 'mini.container.js.bundle', path: '' },
        },
        exposes: [
          { name: 'App', assets: { js: { sync: ['a/chunk.bundle'], async: [] } } },
        ],
        shared: [{ assets: { js: { sync: ['b/chunk.bundle'], async: [] } } }],
      }),
    });

    await expect(
      downloadEmbeddedRemotes({
        declared: ['mini'],
        resolved: [dependency('mini')],
        exclude: [],
        depth: 1,
        bundler: 'repack',
      })
    ).rejects.toThrow(/files "a\/chunk.bundle" and "b\/chunk.bundle" share a name/);
  });
});

describe('writeEmbeddedRemoteFiles', () => {
  it('replaces the embedded files of an earlier build and keeps the rest', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ze-embed-'));
    try {
      writeFileSync(path.join(dir, 'zephyr-remote-0000000000000000-Old.bundle'), 'old');
      writeFileSync(path.join(dir, 'index.android.bundle'), 'host');

      writeEmbeddedRemoteFiles(
        [
          {
            runtime: { name: 'cart' } as never,
            files: [
              {
                fileName: 'zephyr-remote-1111111111111111-Card.bundle',
                content: Buffer.from('card'),
              },
            ],
          },
        ],
        dir
      );

      expect(readdirSync(dir).sort()).toEqual([
        'index.android.bundle',
        'zephyr-remote-1111111111111111-Card.bundle',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
