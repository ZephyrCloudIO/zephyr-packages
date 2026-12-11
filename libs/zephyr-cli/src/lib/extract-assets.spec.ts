import { afterEach, describe, expect, it } from '@rstest/core';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractAssetsFromDirectory } from './extract-assets';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

describe('extractAssetsFromDirectory', () => {
  it('uploads build output and leaves out source maps, dependencies, git and OS files', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'zephyr-cli-assets-'));
    temporaryDirectories.push(directory);
    await Promise.all([
      mkdir(join(directory, 'node_modules', 'dependency'), { recursive: true }),
      mkdir(join(directory, '.git'), { recursive: true }),
      mkdir(join(directory, 'assets'), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(directory, 'index.html'), '<html></html>'),
      writeFile(join(directory, 'assets', 'main.js'), 'console.log("main");'),
      writeFile(join(directory, 'assets', 'main.js.map'), 'source-map'),
      writeFile(
        join(directory, 'node_modules', 'dependency', 'asset.bin'),
        Buffer.from([0, 255])
      ),
      writeFile(join(directory, '.git', 'HEAD'), 'ref: refs/heads/main'),
      writeFile(join(directory, '.DS_Store'), 'finder'),
    ]);

    const assets = Object.values(await extractAssetsFromDirectory(directory));

    expect(assets.map(({ path }) => path).sort()).toEqual([
      'assets/main.js',
      'index.html',
    ]);
  });

  it('returns no assets for a directory it cannot read instead of failing the build', async () => {
    const missing = join(tmpdir(), 'zephyr-cli-assets-missing', String(Date.now()));

    await expect(extractAssetsFromDirectory(missing)).resolves.toEqual({});
  });
});
