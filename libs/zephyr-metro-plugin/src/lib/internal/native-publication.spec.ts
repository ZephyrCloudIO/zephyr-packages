import { expect, it } from '@rstest/core';
import { createHash } from 'node:crypto';
import type { NativeShellRecord } from 'zephyr-native-internal';
import { NativePublication } from './native-publication';
import type { OutputAsset } from './types';

function sha256(value: string | Uint8Array) {
  return createHash('sha256').update(value).digest('hex');
}

const shell: NativeShellRecord = {
  schemaVersion: 1,
  platform: 'ios',
  shellApplicationUid: 'shell.project.org',
  runtimeId: 'v1-' + 'a'.repeat(64),
  expoDigest: 'b'.repeat(64),
  modules: { core: '1#abcd' },
  shared: { react: '19.0.0' },
  capabilities: [],
};

function graph(name: string) {
  return {
    transformOptions: { platform: 'ios' },
    dependencies: new Map([
      [
        'Scanner.tsx',
        {
          path: '/app/Scanner.tsx',
          dependencies: new Map([
            ['camera', { absolutePath: '/app/camera.js', data: { name } }],
          ]),
        },
      ],
    ]),
  } as unknown as Parameters<NativePublication['observe']>[0];
}

it('seals the final manifest for the correct shell and rejects corrupt bundle bytes', () => {
  const assets = {
    'app.bundle': { source: 'container' },
    'exposed/App.bundle': { source: 'login fix' },
    'mf-manifest.json': {
      source: JSON.stringify({
        metaData: {
          globalName: 'app',
          publicPath: 'auto',
          remoteEntry: { name: 'app.bundle', path: '' },
          buildInfo: { hash: sha256('container') },
        },
        exposes: [{ name: 'App', hash: sha256('login fix') }],
        shared: [],
        remotes: [],
      }),
    },
  } as Record<string, OutputAsset>;
  const release = new NativePublication('/app', shell, shell);
  expect(() => release.seal(assets, 'app')).toThrow('No Metro dependency graph');
  release.observe(graph('core'));
  const { manifestDigest, ...binding } = release.seal(assets, 'app');
  const bytes = assets['mf-manifest.json'].source;
  expect(manifestDigest).toEqual(sha256(bytes));
  expect(JSON.parse(bytes.toString()).nativeRuntime).toEqual(binding);
  expect(binding.runtimeId).toBe(shell.runtimeId);
  assets['exposed/App.bundle'].source = 'different';
  expect(() => release.seal(assets, 'app')).toThrow('exposed/App.bundle');
});

it('identifies the importer of a native dependency absent from the target shell', () => {
  const release = new NativePublication('/app', shell, {
    ...shell,
    modules: { 'expo-camera': '2.0.0#abcd' },
  });
  release.observe(graph('expo-camera'));
  expect(() => release.seal({}, 'app')).toThrow('Scanner.tsx requires expo-camera@2.0.0');
});
