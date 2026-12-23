import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { Mock } from '@rstest/core';
import { load_public_dir } from './load_public_dir';
import { loadStaticAssets } from './load_static_assets';
import { load_static_entries } from './load_static_entries';

rs.mock('./load_public_dir', () => ({ load_public_dir: rs.fn() }));
rs.mock('./load_static_entries', () => ({ load_static_entries: rs.fn() }));

const mockLoadPublicDir = load_public_dir as Mock<typeof load_public_dir>;
const mockLoadStaticEntries = load_static_entries as Mock<typeof load_static_entries>;

const options = {
  root: '/repo',
  outDir: '/repo/dist',
  publicDir: '/repo/public',
};

describe('loadStaticAssets', () => {
  beforeEach(() => {
    rs.clearAllMocks();
  });

  it('keeps the output-directory asset for conventional Vite builds', async () => {
    const publicAsset = {
      type: 'asset' as const,
      fileName: 'remoteEntry.js',
      source: 'public copy',
    };
    const outputAsset = {
      type: 'asset' as const,
      fileName: 'remoteEntry.js',
      source: 'emitted copy',
    };
    mockLoadPublicDir.mockResolvedValue([publicAsset] as never);
    mockLoadStaticEntries.mockResolvedValue([outputAsset] as never);

    await expect(loadStaticAssets(options)).resolves.toEqual({
      'remoteEntry.js': outputAsset,
    });
  });

  it('skips the public directory when Vite has none configured', async () => {
    mockLoadStaticEntries.mockResolvedValue([]);

    await loadStaticAssets({ root: '/repo', outDir: '/repo/dist' });

    expect(mockLoadPublicDir).not.toHaveBeenCalled();
    expect(mockLoadStaticEntries).toHaveBeenCalledWith({
      root: '/repo',
      outDir: '/repo/dist',
    });
  });

  it('keys assets by forward-slash paths so Windows spellings collapse', async () => {
    const publicAsset = {
      type: 'asset' as const,
      fileName: 'assets\\logo.svg',
      source: 'public copy',
    };
    const outputAsset = {
      type: 'asset' as const,
      fileName: 'assets/logo.svg',
      source: 'emitted copy',
    };
    mockLoadPublicDir.mockResolvedValue([publicAsset] as never);
    mockLoadStaticEntries.mockResolvedValue([outputAsset] as never);

    await expect(loadStaticAssets(options)).resolves.toEqual({
      'assets/logo.svg': outputAsset,
    });
  });
});
