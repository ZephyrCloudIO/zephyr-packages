import { describe, expect, it } from '@rstest/core';
import { isDevServer, keepLocalDevRemotes } from './keep-local-dev-remotes';

const queryUrl =
  'store_catalog@http://localhost:3001/remoteEntry.js?origin=https://cdn.example.com';

const catalog = {
  name: 'store_catalog',
  version: 'store_catalog@http://localhost:3001/remoteEntry.js',
};

describe('isDevServer', () => {
  it.each([
    [{ RSPACK_SERVE: 'true' }, true],
    [{ WEBPACK_SERVE: 'true' }, true],
    [{ NODE_ENV: 'development' }, false],
  ])('reads %j as %s', (env, expected) => {
    expect(isDevServer(env)).toBe(expected);
  });
});

describe('keepLocalDevRemotes', () => {
  it('resolves local remotes in a build', () => {
    expect(keepLocalDevRemotes([catalog], { devServer: false })).toEqual([catalog]);
  });

  it.each([
    'store_catalog@http://localhost:3001/remoteEntry.js',
    'http://127.0.0.1:3001/mf-manifest.json',
    'store_catalog@http://[::1]:3001/remoteEntry.js',
    'https://catalog.localhost/remoteEntry.js',
    '@store/catalog@http://localhost:3001/remoteEntry.js',
    queryUrl,
    JSON.stringify({ external: catalog.version, shareScope: 'default' }),
    JSON.stringify({ external: queryUrl }),
    JSON.stringify({ external: [catalog.version, queryUrl] }),
    JSON.stringify([catalog.version]),
  ])('does not resolve %s on a dev server', (version) => {
    expect(
      keepLocalDevRemotes([{ name: 'store_catalog', version }], { devServer: true })
    ).toEqual([]);
  });

  it.each([
    'store_catalog',
    'workspace:*',
    'store_catalog@https://cdn.example.com/remoteEntry.js',
    'store_catalog@https://localhost.example.com/remoteEntry.js',
    'store_catalog@https://cdn.example.com/remoteEntry.js?origin=http://localhost:3001',
    'promise new Promise((resolve) => load("http://localhost:3001/remoteEntry.js", resolve))',
    JSON.stringify({ external: 'store_catalog', shareScope: 'http://localhost:3001' }),
    JSON.stringify({ external: [catalog.version, 'a@https://cdn.example.com/a.js'] }),
  ])('resolves %s on a dev server', (version) => {
    const pair = { name: 'store_catalog', version };
    expect(keepLocalDevRemotes([pair], { devServer: true })).toEqual([pair]);
  });

  it('resolves a local remote that zephyr:dependencies declares', () => {
    expect(
      keepLocalDevRemotes([catalog], {
        devServer: true,
        declared: { store_catalog: { version: 'latest' } },
      })
    ).toEqual([catalog]);
  });
});
