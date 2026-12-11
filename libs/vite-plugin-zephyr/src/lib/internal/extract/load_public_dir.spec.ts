import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { Mock } from '@rstest/core';
import { resolve } from 'node:path';
import { readDirRecursiveWithContents } from 'zephyr-agent';
import { load_public_dir } from './load_public_dir';

rs.mock('zephyr-agent', () => ({
  readDirRecursiveWithContents: rs.fn(),
}));

const mockReadDirRecursiveWithContents = readDirRecursiveWithContents as Mock<
  typeof readDirRecursiveWithContents
>;

describe('load_public_dir', () => {
  beforeEach(() => {
    rs.clearAllMocks();
    mockReadDirRecursiveWithContents.mockResolvedValue([]);
  });

  it('keeps conventional public-directory filtering behavior by default', async () => {
    await load_public_dir({ publicDir: '/repo/public', outDir: '/repo/dist' });

    expect(mockReadDirRecursiveWithContents).toHaveBeenCalledWith('/repo/public');
  });

  it('skips files inside outDir and normalizes Windows separators', async () => {
    mockReadDirRecursiveWithContents.mockResolvedValue([
      {
        fullPath: resolve('/repo/icons/logo.svg'),
        relativePath: 'icons\\logo.svg',
        content: Buffer.from('<svg/>'),
      },
      {
        fullPath: resolve('/repo/dist/index.html'),
        relativePath: 'dist/index.html',
        content: Buffer.from('<html/>'),
      },
      {
        fullPath: resolve('/repo/dist-assets/icon.svg'),
        relativePath: 'dist-assets/icon.svg',
        content: Buffer.from('<svg/>'),
      },
    ]);

    const assets = await load_public_dir({ publicDir: '/repo', outDir: '/repo/dist' });

    expect(assets.map((asset) => asset.fileName)).toEqual([
      'icons/logo.svg',
      'dist-assets/icon.svg',
    ]);
  });
});
