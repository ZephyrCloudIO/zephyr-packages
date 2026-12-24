export {
  hasNativeEnvReads,
  planNativeEnvRewrites,
  rewriteEnvReadsToNativeLookup,
  type NativeEnvLookupOptions,
  type NativeEnvRewriteOptions,
} from './lib/native-env-rewrite';
export { writeNativeEnvRuntimePlugin } from './lib/native-env-runtime-module';
export type { NativeEnvRuntimeRoot } from './runtime/env-runtime-plugin';
export { resolveRuntimeManifestUrl } from './lib/resolve-runtime-manifest';
export {
  NATIVE_BUILD_TARGETS,
  assertNativeBuildTarget,
  type NativeBuildTarget,
} from './lib/native-target';
export {
  downloadNativeRemote,
  downloadEmbeddedRemotes,
  isEmbeddedRemoteFile,
  writeEmbeddedRemoteFiles,
  writeEmbeddedRemotesRuntimePlugin,
  type DownloadedRemote,
} from './lib/embed-remotes';
export type { EmbedRemotesConfig, ZephyrNativeConfig } from './lib/native-config';
export {
  createNativeShellRecord,
  readNativeShellRecord,
  assertNativeRequirements,
  nativeRequirements,
  collectNativeInventory,
  type NativeShellRecord,
} from './lib/native-runtime';
export { writeNativeSelectionPlugin } from './lib/native-selection-module';
export { executableFiles } from './runtime/native-selection-plugin';
