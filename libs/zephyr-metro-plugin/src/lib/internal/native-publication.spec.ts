import { expect, it } from '@rstest/core';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertNativeRequirements, type NativeShellRecord } from 'zephyr-native-internal';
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
  modules: { 'react-native': '0.88.0#abc', expo: '58.0.0#def' },
  shared: { react: '19.0.0', 'react-native': '0.88.0' },
  capabilities: [],
};

function graph(absolutePath: string) {
  return {
    transformOptions: { platform: 'ios' },
    dependencies: new Map([
      [
        'Scanner.tsx',
        {
          path: '/app/Scanner.tsx',
          dependencies: new Map([
            ['camera', { absolutePath, data: { name: './camera' } }],
          ]),
        },
      ],
    ]),
  } as unknown as Parameters<NativePublication['observe']>[0];
}

function assetsForRelease() {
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
  return assets;
}

it('binds only the requirements to verified manifest and executable bytes', () => {
  const assets = assetsForRelease();
  const release = new NativePublication('ios', {
    ...shell,
    projectRoot: '/app',
    roots: new Set(),
  });
  expect(() => release.seal(assets, 'app')).toThrow('No Metro dependency graph');
  release.observe(graph('/app/login.js'));
  const { manifestDigest, requirements, ...binding } = release.seal(assets, 'app');
  const bytes = assets['mf-manifest.json'].source;
  expect(manifestDigest).toEqual(sha256(bytes));
  expect(JSON.parse(bytes.toString()).nativeRuntime).toEqual(binding);
  expect(JSON.parse(bytes.toString()).nativeRequirements).toEqual(requirements);
  expect(binding).not.toHaveProperty('runtimeId');
  assets['exposed/App.bundle'].source = 'different';
  expect(() => release.seal(assets, 'app')).toThrow('exposed/App.bundle');
});

it('includes native workspaces reached transitively and excludes unreferenced installed modules', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'metro-native-')));
  try {
    const camera = '2.0.0#abc';
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'expo-camera', version: '2.0.0' })
    );
    const release = new NativePublication('ios', {
      ...shell,
      projectRoot: '/app',
      roots: new Set([root]),
      modules: {
        ...shell.modules,
        'expo-camera': camera,
        'unrelated-native': '1.0.0#123',
      },
    });
    release.observe(graph(join(root, 'src', 'camera.js')));
    release.observe(graph('/app/login.js'));
    const { requirements, requirementsDigest } = release.seal(assetsForRelease(), 'app');
    expect(requirements.modules).toEqual({ ...shell.modules, 'expo-camera': camera });
    const check = (target: NativeShellRecord) =>
      assertNativeRequirements(target, 'scanner', requirements, requirementsDigest);
    expect(() => check(shell)).toThrow('scanner requires expo-camera@2.0.0');
    check({ ...shell, modules: { ...shell.modules, 'expo-camera': camera } });
    expect(() =>
      assertNativeRequirements(
        shell,
        'scanner',
        { ...requirements, modules: shell.modules },
        requirementsDigest
      )
    ).toThrow('digest');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
