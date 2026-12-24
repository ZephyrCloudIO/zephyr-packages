import { expect, it } from '@rstest/core';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { shellRecord, readNativeShellRecord } from './native-runtime';

it('keeps a shell ID across input order changes and rejects a modified record', () => {
  const input = {
    schemaVersion: 1 as const,
    platform: 'ios' as const,
    shellApplicationUid: 'shell.project.org',
    expoDigest: 'a'.repeat(64),
    modules: { core: '1#abc', camera: '2#def' },
    shared: { react: '19.0.0', 'react-native': '0.88.1' },
    capabilities: ['scanner', 'location'],
  };
  const first = shellRecord(input);
  expect(
    shellRecord({
      ...input,
      modules: { camera: '2#def', core: '1#abc' },
      capabilities: ['location', 'scanner'],
    }).runtimeId
  ).toEqual(first.runtimeId);
  for (const update of [
    { platform: 'android' as const },
    { expoDigest: 'b'.repeat(64) },
    { capabilities: ['location'] },
    { shared: { ...input.shared, react: '19.1.1' } },
    { modules: { ...input.modules, camera: '3#567' } },
  ])
    expect(shellRecord({ ...input, ...update }).runtimeId).not.toEqual(first.runtimeId);
  const root = mkdtempSync(join(tmpdir(), 'shell-record-'));
  try {
    const file = join(root, 'native-ios.json');
    writeFileSync(file, JSON.stringify({ ...first, capabilities: ['payments'] }));
    expect(() => readNativeShellRecord(file, 'ios')).toThrow(
      'Invalid ios native shell record'
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
