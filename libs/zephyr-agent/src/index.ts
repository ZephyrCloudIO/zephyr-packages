// hack for angular
export { onIndexHtmlResolved, resolveIndexHtml } from './lib/hacks/resolve-index-html';
// qwik hack - persist
export {
  claimPartialAssetMap,
  claimPartialAssetMapBatch,
  commitPartialAssetMapClaim,
  commitPartialAssetMapClaimBatch,
  getPartialAssetMap,
  removePartialAssetMap,
  rollbackPartialAssetMapClaim,
  rollbackPartialAssetMapClaimBatch,
  savePartialAssetMap,
  takePartialAssetMap,
  type PartialAssetMapClaim,
  type PartialAssetMapClaimBatch,
  type PartialAssetMapScope,
  type PartialAssetMaps,
} from './lib/node-persist/partial-assets-map';

// global utilities
export { getGlobal } from './lib/utils/get-global';
export {
  createZephyrDisabledBuildHooks,
  isZephyrDisabled,
  logZephyrDisabled,
  ZE_DISABLED_MESSAGE,
  type ZephyrDisabledBuildHooks,
} from './lib/utils/ze-disabled';
export {
  readDirRecursive,
  readDirRecursiveWithContents,
  type FileInfo,
  type ReadDirRecursiveOptions,
} from './lib/utils/read-dir-recursive';
export {
  uploadOutputToZephyr,
  type UploadOutputToZephyrOptions,
  type UploadOutputToZephyrResult,
} from './lib/upload-output-to-zephyr';

// security
export { redactString } from './lib/security/redaction';

// errors
export { ZeErrors, ZephyrError, type ZephyrErrorOperation } from './lib/errors';
export {
  getZephyrErrorCategory,
  getZephyrErrorCodeCategory,
  handleGlobalError,
  isZephyrUnreachableError,
  shouldFailBuild,
  type HandleGlobalErrorOptions,
  type ZephyrErrorCategory,
} from './lib/errors';

// Project configuration
export {
  defineConfig,
  getZephyrConfig,
  type ResolvedZephyrConfig,
  type ZephyrConfig,
  type ZephyrDependencyUrlMode,
} from './lib/build-context/zephyr-config';

// deploy result
export type { PendingApproval } from './lib/deployment/deploy-pending';
export type { SkippedFile } from './lib/edge-actions/upload-log-data';
export {
  getAllAppDeployResults,
  getAllDeployedApps,
  getAppDeployResult,
  type DeployResult,
} from './lib/node-persist/app-deploy-result-cache';

// logger
export { ze_log } from './lib/logging';
export {
  DEFAULT_LOG_FLUSH_TIMEOUT_MS,
  logFn,
  type JsonValue,
  type LogContext,
  type LogEventOptions,
  type ZeLogger,
} from './lib/logging/ze-log-event';
export {
  serializeLogError,
  type SerializedLogError,
} from './lib/logging/serialize-log-error';
export {
  ZE_BUILD_ID_HEADER,
  ZE_LOG_FIELD_ATTRIBUTES,
  ZE_USER_AGENT_PRODUCT,
  ZeLogFields,
  ZephyrAttributes,
  type ZephyrAttributeName,
} from './lib/logging/telemetry-contract';
export {
  formatUserAgent,
  getRequestIdentity,
  withRequestIdentity,
  type RequestIdentity,
} from './lib/http/request-identity';
export {
  initializeLogRun,
  getCurrentRunDir,
  resetLogRun,
  writeLogToFile,
  writeRunSummary,
  isFileLoggingEnabled,
  getLogBasePath,
  getLogFormat,
  type StructuredLogData,
} from './lib/logging/file-logger';

// default transformers
export {
  applyBaseHrefToAssets,
  normalizeBasePath,
} from './lib/transformers/ze-basehref-handler';
export { zeBuildAssets } from './lib/transformers/ze-build-assets';
export {
  buildAssetsMapMock as buildAssetsMap,
  type ZeBuildAssetsMap,
} from './lib/transformers/ze-build-assets-map';
export { zeBuildDashData } from './lib/transformers/ze-build-dash-data';
export {
  convertResolvedDependencies,
  createManifestAsset,
  createManifestContent,
  createZephyrManifest,
} from './lib/transformers/ze-create-manifest';
export {
  resolveMfManifestPath,
  type MfManifestConfig,
} from './lib/transformers/resolve-mf-manifest-path';

// Read-only identity and credential lookups for `ze-cli doctor --online`
export {
  resolvePreflightApplicationUid,
  type PreflightApplicationUid,
} from './lib/build-context/resolve-application-uid';
export {
  probeHttp,
  type HttpProbeOptions,
  type HttpProbeResult,
} from './lib/http/probe-http';
export {
  resolvePreflightCredentials,
  type PreflightCredentials,
} from './lib/node-persist/token';

// The access token a build used. Post-build tools (e.g. the preview environment action)
// call it in the same job to reuse the cached ZE_CI_TOKEN exchange.
export { evictRejectedCiAccessToken, getToken } from './lib/node-persist/token';

// Auth related exports
export { DEFAULT_AUTH_COMPLETION_TIMEOUT_MS, TOKEN_EXPIRY } from './lib/auth/auth-flags';
export { setAuthOrigin, type ZeAuthOrigin } from './lib/auth/auth-origin';

// Zephyr Edge is the main class which should be used
export {
  ApplicationContext,
  ApplicationContextRegistry,
  BuildParticipantFailedError,
  BuildSession,
  BuildSessionAbortedError,
  BuildSessionAssetCollisionError,
  BuildSessionNotReadyError,
  BuildSessionRollbackError,
  BuildSessionStateError,
  ZephyrEngine,
  is_zephyr_dependency_pair,
  readPackageJson,
  type ApplicationContextOptions,
  type ApplicationContextRegistryLocator,
  type BeginBuildOptions,
  type BuildContribution,
  type BuildParticipant,
  type BuildParticipantRole,
  type BuildSessionFailureCallback,
  type BuildSessionIdentity,
  type BuildSessionLifecycleCallback,
  type BuildSessionPublication,
  type BuildSessionReadiness,
  type BuildSessionStatus,
  type PublishedBuildContribution,
  type ZeDependencyPair,
  type ZephyrDependencies,
  type ZephyrEngineOptions,
} from './zephyr-engine';
export type { Platform, ZephyrBuildHooks, DeploymentInfo } from './zephyr-engine';
export {
  create_dependency_build_context,
  getResolveFailureCode,
  resolve_remote_dependency,
  type ZeResolvedDependency,
} from './zephyr-engine/resolve_remote_dependency';
export {
  applyTargetPlaceholder,
  parseZeDependency,
} from './lib/build-context/ze-util-parse-ze-dependencies';
export {
  assertZephyrBuildTarget,
  assertZephyrBundlerBuildTarget,
  ZEPHYR_MANIFEST_FILENAME,
} from 'zephyr-edge-contract';
export type {
  ZephyrBuildTarget,
  ZephyrBundlerBuildTarget,
  ZephyrLegacyModuleFederationConfig,
  ZephyrModuleFederationBuildMetadata,
  ZephyrModuleFederationConfig,
} from 'zephyr-edge-contract';

// Environment variable utilities
export {
  buildEnvImportMap,
  buildEnvImportMapScript,
  buildEnvModuleSource,
  rewriteEnvReadsToVirtualModule,
  type RemoteEntry,
  VIRTUAL_SPECIFIER,
  detectEnvReads,
  buildImportMap,
  injectImportMap,
  buildModulePreload,
  injectBeforeHeadClose,
  buildEnvJsonAsset,
  generateManifestContent,
  calculateManifestHash,
  collectZEPublicVars,
} from './lib/env-variables';
