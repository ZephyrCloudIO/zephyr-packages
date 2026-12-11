import { describe, expect, it } from '@rstest/core';
import type { Source } from 'zephyr-edge-contract';
import { buildWebpackAssetMap } from './build-webpack-assets-map';

class OriginalSource {
  bufferCalls = 0;

  constructor(private readonly content: Buffer) {}

  size(): number {
    return this.content.length;
  }

  source(): Buffer {
    return this.content;
  }

  buffer(): Buffer {
    this.bufferCalls += 1;
    return this.content;
  }
}

class UnsupportedSource {
  size(): number {
    return 0;
  }
}

describe('buildWebpackAssetMap', () => {
  it('preserves opaque OriginalSource bytes', async () => {
    const binary = Buffer.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47]);
    const source = new OriginalSource(binary);
    const assets = await buildWebpackAssetMap(
      {
        'assets/icon.bin': source as unknown as Source,
      },
      {}
    );

    const asset = Object.values(assets)[0];
    expect(asset).toEqual(
      expect.objectContaining({
        path: 'assets/icon.bin',
        size: binary.length,
      })
    );
    expect(asset?.buffer).toBe(binary);
    expect(Buffer.compare(asset?.buffer as Buffer, binary)).toBe(0);
    expect(source.bufferCalls).toBe(1);
  });

  it('skips a source without readable bytes and keeps the readable assets', async () => {
    const binary = Buffer.from('console.log(1);');
    const assets = await buildWebpackAssetMap(
      {
        'assets/opaque.bin': new UnsupportedSource() as unknown as Source,
        'main.js': new OriginalSource(binary) as unknown as Source,
      },
      {}
    );

    expect(Object.values(assets).map((asset) => asset.path)).toEqual(['main.js']);
  });
});
