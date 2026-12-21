import { buildAssetsMap, onIndexHtmlResolved, ze_log, zeBuildAssets } from 'zephyr-agent';
import type { Source, ZeBuildAssetsMap } from 'zephyr-edge-contract';

function getAssetType(asset: Source): string {
  return asset?.constructor?.name ?? typeof asset;
}

function extractBuffer(asset: Source): Buffer | string | undefined {
  // Webpack's Source contract exposes `buffer()` for the byte-exact form. Do not use a
  // constructor-name allowlist: valid source subclasses such as OriginalSource would
  // otherwise be silently omitted from the uploaded assets.
  try {
    if (typeof asset?.buffer === 'function') {
      const content = asset.buffer();
      if (Buffer.isBuffer(content) || typeof content === 'string') {
        return content;
      }
    }
  } catch {
    // Some compatible sources only expose source(); try that form below.
  }

  try {
    if (typeof asset?.source === 'function') {
      const content = asset.source();
      if (Buffer.isBuffer(content) || typeof content === 'string') {
        return content;
      }
    }
  } catch {
    // buildAssetsMap logs and skips a source without readable bytes.
  }

  return undefined;
}

export interface BuildWebpackAssetMapOptions {
  wait_for_index_html?: boolean;
}

export async function buildWebpackAssetMap(
  assets: Record<string, Source>,
  props: BuildWebpackAssetMapOptions
): Promise<ZeBuildAssetsMap> {
  const { wait_for_index_html } = props;

  ze_log.upload('Building assets map from webpack assets.');
  const assetsMap: ZeBuildAssetsMap = buildAssetsMap(assets, extractBuffer, getAssetType);

  if (wait_for_index_html) {
    ze_log.upload('Assets map built. Checking for index.html waiter.');

    const index_html_content = await onIndexHtmlResolved();
    const index_html_asset = zeBuildAssets({
      filepath: 'index.html',
      content: index_html_content,
    });
    assetsMap[index_html_asset.hash] = index_html_asset;
    ze_log.misc('Index.html added to assets map.');
  }

  return assetsMap;
}
