import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { Mock } from '@rstest/core';
import * as path from 'node:path';
import { readDirRecursiveWithContents } from 'zephyr-agent';
import { load_static_entries } from './load_static_entries';

rs.mock('zephyr-agent', () => ({
  readDirRecursiveWithContents: rs.fn(),
}));

const mockReadDirRecursiveWithContents = readDirRecursiveWithContents as Mock<
  typeof readDirRecursiveWithContents
>;

describe('load_static_entries', () => {
  beforeEach(() => {
    rs.clearAllMocks();
    mockReadDirRecursiveWithContents.mockResolvedValue([]);
  });

  it('uses the ordinary recursive-reader defaults for web output', async () => {
    await load_static_entries({ root: '/repo', outDir: 'dist' });

    expect(mockReadDirRecursiveWithContents).toHaveBeenCalledWith(
      path.resolve('/repo', 'dist')
    );
  });

  it('publishes output files under their forward-slash relative paths', async () => {
    mockReadDirRecursiveWithContents.mockResolvedValue([
      {
        fullPath: '/repo/dist/assets/app.js',
        relativePath: 'assets\\app.js',
        content: Buffer.from('console.log(1)'),
      },
    ]);

    const [asset] = await load_static_entries({ root: '/repo', outDir: 'dist' });

    expect(asset).toMatchObject({
      fileName: 'assets/app.js',
      name: 'app.js',
      type: 'asset',
    });
  });
});
