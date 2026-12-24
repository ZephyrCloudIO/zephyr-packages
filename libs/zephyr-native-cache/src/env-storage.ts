import NativeMFECache from './NativeMFECache';

/**
 * File-backed ZephyrNativeEnvStorage over the MFECache native module; undefined when it
 * is not linked.
 */
export function createNativeEnvStorage() {
  const native = NativeMFECache;
  if (!native) return undefined;

  const filePath = async (key: string) =>
    `${await native.getDocumentDirectory()}/zephyr-env-${await native.sha256String(key)}.json`;

  return {
    async download(url: string, key: string) {
      const result = await native.downloadFile(url, await filePath(key));
      return result.sha256;
    },
    async getItem(key: string) {
      const file = await filePath(key);
      if (!(await native.fileExists(file))) return undefined;
      return native.readFile(file, 'utf8');
    },
    async setItem(key: string, value: string) {
      const file = await filePath(key);
      await native.writeFile(file, value, 'utf8');
    },
  };
}
