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
  downloads: DownloadedRemote[]
): string {
  const origin = new URL(target.origin);
  if (
    origin.protocol !== 'https:' ||
    origin.origin !== target.origin ||
    !target.environmentId ||
    !downloads.length ||
    Object.keys(target.remotes).length !== downloads.length ||
    !target.shellApplicationUid ||
    !/^v1-[a-f0-9]{64}$/.test(target.runtimeId)
  ) {
    throw new Error(
      'Expected an HTTPS environment origin and a complete native selection'
    );
  }
  const identities = new Set<string>();
  const globals = new Set<string>();
  const names = new Set<string>();
  const copies = downloads.map(({ runtime, files }) => {
    const selection = target.remotes[runtime.name];
    if (
      !selection?.applicationUid ||
      names.has(runtime.name) ||
      identities.has(selection.applicationUid) ||
      globals.has(runtime.globalName)
    ) {
      throw new Error('Missing or duplicate native remote: ' + runtime.name);
    }
    names.add(runtime.name);
    identities.add(selection.applicationUid);
    globals.add(runtime.globalName);
    const assets = executableFiles(
      runtime.manifest,
      { platform: target.platform, requirementsDigest: selection.requirementsDigest },
      runtime.globalName
    );
    const byName = new Map(files.map((file) => [file.fileName, file.content]));
    for (const [name, digest] of assets) {
      const file = byName.get(runtime.files[name]);
      if (!file || createHash('sha256').update(file).digest('hex') !== digest) {
        throw new Error(`Unverified embedded native release asset: ${name}`);
      }
    }
    return runtime;
  });
  const plugin = path.join(__dirname, '..', 'runtime', 'native-selection-plugin.js');
  return writeGeneratedModule(
    outDir,
    'native-selection',
    `'use strict';
var createPlugin = require(${jsLiteral(plugin)}).createNativeSelectionPlugin;
module.exports = function zephyrSelection() {
  return createPlugin(${jsLiteral(target)}, ${jsLiteral(copies)});
};
`
  );
}
