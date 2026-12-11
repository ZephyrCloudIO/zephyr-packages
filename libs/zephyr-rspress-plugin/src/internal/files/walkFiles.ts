import { readDirRecursive } from 'zephyr-agent';
import { join } from 'node:path';

/** Lists emitted Rspress assets using package-relative POSIX keys. */
export async function walkFiles(dir: string, prefix = ''): Promise<string[]> {
  const files = await readDirRecursive(dir);

  return files.map((file) =>
    (prefix ? join(prefix, file.relativePath) : file.relativePath).replace(/\\/g, '/')
  );
}
