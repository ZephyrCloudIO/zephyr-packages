import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { DownloadedRemote } from './embed-remotes';
import { jsLiteral, writeGeneratedModule } from './generated-module';
import {
  executableFiles,
  type NativeSelection,
} from '../runtime/native-selection-plugin';

/** Bind the exact shell identity and the verified offline copy into the host. */
export function writeNativeSelectionPlugin(
  outDir: string,
  target: NativeSelection,
  downloaded: DownloadedRemote
): string {
  const { runtime, files } = downloaded;
  const origin = new URL(target.origin);
  if (
    origin.protocol !== 'https:' ||
    origin.origin !== target.origin ||
    !target.environmentId ||
    !target.applicationUid ||
    !target.shellApplicationUid ||
    !/^v1-[a-f0-9]{64}$/.test(target.runtimeId)
  ) {
    throw new Error(
      'Expected an HTTPS environment origin and a complete native selection'
    );
  }
  const assets = executableFiles(runtime.manifest, target, runtime.globalName);
  for (const [name, digest] of assets) {
    const file = files.find((entry) => entry.fileName === runtime.files[name]);
    if (!file || createHash('sha256').update(file.content).digest('hex') !== digest) {
      throw new Error(`Unverified embedded native release asset: ${name}`);
    }
  }
  const plugin = path.join(__dirname, '..', 'runtime', 'native-selection-plugin.js');
  return writeGeneratedModule(
    outDir,
    'native-selection',
    `'use strict';
var createPlugin = require(${jsLiteral(plugin)}).createNativeSelectionPlugin;
module.exports = function zephyrSelection() {
  return createPlugin(${jsLiteral(target)}, ${jsLiteral(runtime)});
};
`
  );
}
