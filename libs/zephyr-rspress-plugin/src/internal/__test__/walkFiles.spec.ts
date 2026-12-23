import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { Mock } from '@rstest/core';

import { readDirRecursive } from 'zephyr-agent';
import { walkFiles } from '../files/walkFiles';

rs.mock('zephyr-agent', () => ({
  readDirRecursive: rs.fn(),
}));

describe('walkFiles', () => {
  beforeEach(() => {
    rs.clearAllMocks();
  });

  it('normalizes Windows relative paths to POSIX snapshot keys before asset mapping', async () => {
    (readDirRecursive as Mock).mockResolvedValue([
      {
        fullPath: 'C:\\package\\dist\\static\\js\\remoteEntry.js',
        relativePath: 'static\\js\\remoteEntry.js',
      },
      {
        fullPath: 'C:\\package\\dist\\index.html',
        relativePath: 'index.html',
      },
    ]);

    await expect(walkFiles('C:\\package\\dist', 'package\\artifacts')).resolves.toEqual([
      'package/artifacts/static/js/remoteEntry.js',
      'package/artifacts/index.html',
    ]);
    expect(readDirRecursive).toHaveBeenCalledWith('C:\\package\\dist');
  });

  it('returns unprefixed relative paths from the default reader', async () => {
    (readDirRecursive as Mock).mockResolvedValue([
      {
        fullPath: '/dist/static/js/main.js',
        relativePath: 'static/js/main.js',
      },
    ]);

    await expect(walkFiles('/dist')).resolves.toEqual(['static/js/main.js']);
    expect(readDirRecursive).toHaveBeenCalledWith('/dist');
  });
});
