/** Documents, Zephyr manifests and pre-gzipped files stay on the direct upload path. */
export function canRouteToObjectStorage(path: string): boolean {
  return !/\.(?:html?|gz)$|zephyr-manifest\.json$/i.test(path);
}
