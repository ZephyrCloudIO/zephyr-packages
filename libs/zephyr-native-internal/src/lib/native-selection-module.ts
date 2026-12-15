import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { DownloadedRemote, EmbeddedRemoteRuntime } from './embed-remotes';
import { jsLiteral, writeGeneratedModule } from './generated-module';
import {
  executableFiles,
  type NativeSelection,
} from '../runtime/native-selection-plugin';

/**
 * Metro registers entries in declaration order. MF rejects a new alias that prefixes any
 * earlier alias or container. Requests can use either identifier, so a new container must
 * also be distinct from every earlier alias.
 */
export function assertNativeRegistrations(
  hostName: string,
  remotes: readonly Pick<EmbeddedRemoteRuntime, 'name' | 'globalName'>[]
): void {
  const registered = new Set<string>();
  for (const { name: alias, globalName } of remotes) {
    if (
      globalName === hostName ||
      globalName === '__CACHE__' ||
      Object.hasOwn(Object.prototype, globalName)
    ) {
      throw new Error(
        `Native remote "${alias}" cannot use reserved global "${globalName}"`
      );
    }
    if (registered.has(globalName))
      throw new Error(`Ambiguous native remote global "${globalName}" for "${alias}"`);
    for (const previous of registered) {
      if (previous.startsWith(alias)) {
        throw new Error(
          `Native remote alias "${alias}" conflicts with earlier name or alias "${previous}". Declare shorter aliases first or rename the remote.`
        );
      }
    }
    registered.add(alias);
    registered.add(globalName);
  }
}

/** Bind the exact shell identity and the verified offline copy into the host. */
export function writeNativeSelectionPlugin(
  outDir: string,
  target: NativeSelection,
  downloads: DownloadedRemote[],
  hostName: string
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
  assertNativeRegistrations(
    hostName,
    downloads.map(({ runtime }) => runtime)
  );
  const identities = new Set<string>();
  const copies = downloads.map(({ runtime, files }) => {
    const selection = target.remotes[runtime.name];
    if (!selection?.applicationUid || identities.has(selection.applicationUid)) {
      throw new Error('Missing or duplicate native remote: ' + runtime.name);
    }
    identities.add(selection.applicationUid);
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
