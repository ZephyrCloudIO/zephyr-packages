import type { ZeApplicationConfig } from '../node-persist/upload-provider-options';

/** Files and snapshots must visit the same edges, once each, under the same name. */
export function additionalUploadTargets(
  config: Pick<ZeApplicationConfig, 'EDGE_URL' | 'ENVIRONMENTS'>
) {
  const seen = new Set([new URL(config.EDGE_URL).href]);
  return Object.entries(config.ENVIRONMENTS ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .filter(([, target]) => {
      const url = new URL(target.edgeUrl).href;
      if (seen.has(url)) return false;
      seen.add(url);
      return true;
    });
}
