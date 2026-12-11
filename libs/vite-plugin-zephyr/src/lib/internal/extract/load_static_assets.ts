import type { ZephyrInternalOptions } from '../types/zephyr-internal-options';
import type { ZephyrOutputBundle } from '../types/zephyr-output';
import { normalizeVitePath } from '../utils/normalize-vite-path';
import { load_public_dir } from './load_public_dir';
import { load_static_entries } from './load_static_entries';

export async function loadStaticAssets(
  vite_internal_options: ZephyrInternalOptions
): Promise<ZephyrOutputBundle> {
  const bundle: ZephyrOutputBundle = {};

  const assetSources = [
    // Only load if specified
    vite_internal_options.publicDir
      ? load_public_dir({
          outDir: vite_internal_options.outDir,
          publicDir: vite_internal_options.publicDir,
        })
      : [],
    load_static_entries({
      root: vite_internal_options.root,
      outDir: vite_internal_options.outDir,
    }),
  ];

  for await (const assets of assetSources) {
    for (const asset of assets) {
      bundle[normalizeVitePath(asset.fileName)] = asset;
    }
  }

  return bundle;
}
