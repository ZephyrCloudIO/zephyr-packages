import { isCI } from 'ci-info';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ZephyrDependency } from 'zephyr-edge-contract';
import {
  assertZephyrBuildTarget,
  type Snapshot,
  ZEPHYR_MANIFEST_FILENAME,
  type ZeBuildAsset,
  type ZeBuildAssetsMap,
  type ZephyrBuildTarget,
  ZeUtils,
  type ZephyrBuildStats,
  type ZephyrPluginOptions,
  createApplicationUid,
  flatCreateSnapshotId,
} from 'zephyr-edge-contract';
import { checkAuth } from '../lib/auth/login';
import type { ZePackageJson } from '../lib/build-context/ze-package-json.type';
import { resolveBuildEnv } from '../lib/build-context/build-env';
import { applyTargetPlaceholder } from '../lib/build-context/ze-util-parse-ze-dependencies';
import { type ZeGitInfo, getGitInfo } from '../lib/build-context/ze-util-get-git-info';
import { getPackageJson } from '../lib/build-context/ze-util-read-package-json';
import {
  getZephyrConfig,
  mergeRemoteDependencies,
  type ResolvedZephyrConfig,
} from '../lib/build-context/zephyr-config';
import {
  formatPendingApprovals,
  PUBLIC_PENDING_APPROVAL,
  type PendingList,
} from '../lib/deployment/deploy-pending';
import { mayBePublicCiLog } from '../lib/build-context/ci-log-visibility';
import { writePendingStepSummary } from '../lib/deployment/pending-step-summary';
import { getUploadStrategy } from '../lib/deployment/get-upload-strategy';
import type { SkippedFile } from '../lib/edge-actions/upload-log-data';
import { get_hash_list } from '../lib/edge-hash-list/distributed-hash-control';
import { get_missing_assets } from '../lib/edge-hash-list/get-missing-assets';
import { getApplicationConfiguration } from '../lib/edge-requests/get-application-configuration';
import { getBuildId } from '../lib/edge-requests/get-build-id';
import { withRequestIdentity } from '../lib/http/request-identity';
import {
  type HandleGlobalErrorOptions,
  ZeErrors,
  ZephyrError,
  isZephyrUnreachableError,
  shouldFailBuild,
} from '../lib/errors';
import { ze_log } from '../lib/logging';
import { cyanBright, greenBright, white, yellow } from '../lib/logging/picocolor';
import { type ZeLogger, logFn, logger } from '../lib/logging/ze-log-event';
import { setAppDeployResult } from '../lib/node-persist/app-deploy-result-cache';
import type { ZeApplicationConfig } from '../lib/node-persist/upload-provider-options';
import { zeBuildAssets } from '../lib/transformers/ze-build-assets';
import { createSnapshot } from '../lib/transformers/ze-build-snapshot';
import {
  convertResolvedDependencies,
  createManifestContent,
} from '../lib/transformers/ze-create-manifest';
import { maybeShowOutdatedPluginWarning } from '../lib/version/outdated-plugin-warning';
import {
  resolveZephyrPluginIdentity,
  resolveZephyrPluginPackageName,
  type ZephyrPluginIdentity,
} from '../lib/version/plugin-package-name';
import { getZephyrAgentVersion } from '../lib/version/zephyr-agent-version';
import { describeLabelFallback } from './describe_label_fallback';
import {
  type ZeResolvedDependency,
  create_dependency_build_context,
  resolve_remote_dependency,
} from './resolve_remote_dependency';
import {
  engineBuilderIdentity,
  engineLogContext,
  reportBuildFailure,
  withAvailableEngineRequestIdentity,
  withEngineRequestIdentity,
} from './engine-telemetry';
import type {
  ZephyrEngineBuilderTypes,
  ZephyrEngineOptions,
} from './zephyr-engine.types';

export { ApplicationContext, ApplicationContextRegistry } from './application-context';
export {
  BuildParticipantFailedError,
  BuildSession,
  BuildSessionAbortedError,
  BuildSessionAssetCollisionError,
  BuildSessionNotReadyError,
  BuildSessionRollbackError,
  BuildSessionStateError,
} from './build-session';
export type {
  ApplicationContextOptions,
  ApplicationContextRegistryLocator,
  BeginBuildOptions,
  BuildContribution,
  BuildParticipant,
  BuildParticipantRole,
  BuildSessionIdentity,
  BuildSessionFailureCallback,
  BuildSessionLifecycleCallback,
  BuildSessionPublication,
  BuildSessionReadiness,
  BuildSessionStatus,
  PublishedBuildContribution,
  ZephyrEngineBuilderTypes,
  ZephyrEngineOptions,
} from './zephyr-engine.types';
export interface ZeApplicationProperties {
  org: string;
  project: string;
  name: string;
  version: string;
}

/** @deprecated Prefer `ZephyrBuildTarget` from `zephyr-edge-contract`. */
export type Platform = ZephyrBuildTarget | undefined;

export type DeferredZephyrEngine = {
  zephyr_engine_defer: Promise<ZephyrEngine>;
  zephyr_defer_create(options: ZephyrEngineOptions): void;
};

export interface ZeDependencyPair {
  name: string;
  version: string;
}

export interface BuildProperties {
  // output path
  output: string;
  // base href for assets, used to prefix asset paths
  baseHref?: string;
}

export function is_zephyr_dependency_pair(
  dep: ZeDependencyPair | undefined | null
): dep is ZeDependencyPair {
  return !!dep;
}

export function is_zephyr_resolved_dependency(
  dep: ZeResolvedDependency | null
): dep is ZeResolvedDependency {
  return dep !== null;
}

export interface ZeUser {
  username: string;
  email: string;
  user_uuid: string;
  jwt: string;
}

export interface ZephyrBuildHooks {
  /**
   * Called after a successful upload. Skipped while publication is pending or when the
   * upload fails. A denied deployment (`ZE10038`) includes the kept version's URL in
   * `data.versionUrl` only after confirmation. Errors thrown here are logged and do not
   * fail the build.
   */
  onDeployComplete?: (deploymentInfo: DeploymentInfo) => void | Promise<void>;
}

export interface DeploymentInfo {
  url: string;
  /** Size refusals on this deployment. The hook runs after targets can move. */
  skippedFiles: SkippedFile[];
  snapshotId: string | null;
  snapshot: Snapshot;
  federatedDependencies: ZeResolvedDependency[];
  buildStats: ZephyrBuildStats;
}

/**
 * IMPORTANT: do NOT add methods to this class, keep it lean! IMPORTANT: use `await
 * ZephyrEngine.create(context)` to create an instance ZephyrEngine instance represents
 * current state of a build if there are methods - they should call pure functions from
 * ./internal
 */
export class ZephyrEngine {
  // npm and git properties initialized in `create` method
  npmProperties!: ZePackageJson;
  gitProperties!: ZeGitInfo;
  zephyrConfig!: ResolvedZephyrConfig;
  // generated in the `create` constructor
  application_uid!: string;

  // load once properties
  application_configuration!: Promise<ZeApplicationConfig>;
  applicationProperties!: ZeApplicationProperties;
  logger!: Promise<ZeLogger>;

  // build context properties
  env: {
    isCI: boolean;
    target: Platform;
    /**
     * Build Env of this build (`ZE_ENV`, else the config `buildEnv` for the current
     * `target`): the label a tag's Build Env condition matches. Resolved on every read,
     * so it follows a target set after `create`.
     */
    readonly env?: string | undefined;
    ssr?: boolean;
  } = createEngineEnv(this);
  buildProperties: BuildProperties = { output: './dist' };
  builder: ZephyrEngineBuilderTypes;
  /** Plugin package and version, for log context and the User-Agent. */
  plugin_identity: ZephyrPluginIdentity = {};

  // resolved dependencies
  federated_dependencies: ZeResolvedDependency[] | null = null;
  // build hook properties
  build_start_time: number | null = null;
  build_id: Promise<string> | null = null;
  snapshotId: Promise<string> | null = null;
  hash_list: Promise<{ hash_set: Set<string> }> | null = null;
  resolved_hash_list: { hash_set: Set<string> } | null = null;
  version_url: string | null = null;
  /** Confirmed target URLs returned with the build stats. */
  target_urls: string[] | null = null;
  /** A queued edge publication that has not yet been confirmed. */
  pending_publication_id: string | null = null;
  /** Environments waiting for a deploy approval, set when build stats are uploaded. */
  pending_approvals: PendingList | null = null;
  /** Size refusals for this build only, one per affected file and edge. */
  skipped_files?: SkippedFile[];
  // time it took to finish uploading build stats
  build_stats_time: number | null = null;
  // Store snapshot with env vars for use in buildStats
  snapshot_with_envs: Snapshot | null = null;
  // Store env vars temporarily for API to use (not in snapshot)
  ze_env_vars: Record<string, string> | null = null;
  // Store env vars hash for API to use
  ze_env_vars_hash: string | null = null;
  // Version of worker engine that processed snapshot upload
  worker_version: string | null = null;
  // Whether `build:failed` was already sent for the current logger's build. It outlives
  // the build reset so a plugin's later `build_failed(error)` cannot report it twice.
  build_failure_reported = false;

  /** Whether this engine still owns state that must be finished or rolled back. */
  get hasActiveBuild(): boolean {
    return (
      this.build_start_time !== null || this.build_id !== null || this.snapshotId !== null
    );
  }

  get zephyr_dependencies(): Record<string, ZephyrDependency> {
    return convertResolvedDependencies(this.federated_dependencies ?? []);
  }

  /** This is intentionally PRIVATE use `await ZephyrEngine.create(context)` */
  private constructor(options: ZephyrEngineOptions) {
    this.builder = options.builder;
  }

  static defer_create(): DeferredZephyrEngine {
    let resolve: (value: ZephyrEngine) => void;
    let reject: (reason?: unknown) => void;
    let creationStarted = false;

    const zephyr_engine_defer = new Promise<ZephyrEngine>((res, rej) => {
      resolve = res;
      reject = rej;
    });

    // Engine initialization starts in an early bundler hook, while the first await often
    // happens in a much later output hook. Mark the promise handled immediately so a fast
    // initialization failure cannot become an unhandledRejection in between. Awaiting the
    // original promise still observes the same rejection.
    void zephyr_engine_defer.catch(() => undefined);

    return {
      zephyr_engine_defer,

      zephyr_defer_create(options: ZephyrEngineOptions) {
        // Reusable plugin instances can receive buildStart/config hooks for every watch
        // generation. They must reuse the resolved engine, not allocate abandoned engines.
        if (creationStarted) return;
        creationStarted = true;
        void ZephyrEngine.create(options).then(resolve, reject);
      },
    };
  }

  /** Create one initialized engine and allocate its first logical build generation. */
  static async create(options: ZephyrEngineOptions): Promise<ZephyrEngine> {
    if (options.target !== undefined) {
      assertZephyrBuildTarget(options.target, 'ZephyrEngine.create({ target })');
    }
    const context = options.context || process.cwd();
    const zephyrConfig = getZephyrConfig(context);

    ze_log.init(`Initializing: Zephyr Engine for ${context}...`);
    const ze = new ZephyrEngine({ context, builder: options.builder });
    if (options.target !== undefined) {
      ze.env.target = options.target;
    }
    ze.zephyrConfig = zephyrConfig;

    ze_log.init('Initializing: npm package info...');

    ze.npmProperties = await getPackageJson(context, zephyrConfig);
    const pluginPackageName = resolveZephyrPluginPackageName(
      ze.npmProperties,
      options.builder
    );
    void maybeShowOutdatedPluginWarning(pluginPackageName);
    ze.plugin_identity = resolveZephyrPluginIdentity(
      ze.npmProperties,
      options.builder,
      context
    );

    ze_log.init('Initializing: git info...');
    ze.gitProperties = await getGitInfo(context, zephyrConfig);
    // mut: set application_uid and applicationProperties
    mut_zephyr_app_uid(ze);
    const application_uid = ze.application_uid;

    // starting async load of application configuration, build_id and hash_list

    // Requests made before a build exists still identify the builder and plugin.
    const builderIdentity = engineBuilderIdentity(ze);

    ze_log.init('Initializing: checking authentication...');
    await withRequestIdentity(builderIdentity, () => checkAuth(ze.gitProperties));

    ze_log.init('Initialized: loading application configuration...');

    ze.application_configuration = withRequestIdentity(builderIdentity, () =>
      getApplicationConfiguration({ application_uid })
    );

    ze.application_configuration
      .then((appConfig) => {
        const { username, email, EDGE_URL } = appConfig;
        ze_log.init('Loaded: application configuration', { username, email, EDGE_URL });
      })
      .catch((err) => ze_log.init(`Failed to get application configuration: ${err}`));

    try {
      await ze.start_new_build();
      const [initializedLogger, { username }, buildId] = await Promise.all([
        ze.logger,
        ze.application_configuration,
        ze.build_id,
      ]);
      initializedLogger({
        level: 'info',
        action: 'build:info:user',
        ignore: true,
        message: `Hi ${cyanBright(username)}!\n${white(application_uid)}${yellow(
          `#${buildId}`
        )}\n`,
      });

      return ze;
    } catch (error: unknown) {
      // start_new_build completed, so any later initialization/logging failure owns an
      // active build identity that must not escape through a rejected create() call.
      if (ze.hasActiveBuild) {
        await ze.build_failed(error);
      }
      throw error;
    }
  }

  /**
   * Accept two argument to resolve remote dependencies:
   *
   * @param dependencyPair, Includes name and versions (the url includes localhost),
   * @param platform, Atm this is React Native specific to resolve correct platform `ios`
   *   or `android`
   */
  async resolve_remote_dependencies(
    deps: ZeDependencyPair[],
    defaultLibraryType = 'var',
    options: HandleGlobalErrorOptions = {}
  ): Promise<ZeResolvedDependency[] | null> {
    if (!deps) {
      return null;
    }

    const ze_dependencies = this.npmProperties.zephyrDependencies;
    const platform = this.env.target ?? 'web';
    assertZephyrBuildTarget(platform, 'ZephyrEngine.env.target');
    const build_context = await create_dependency_build_context(this, platform);

    ze_log.remotes(
      'resolve_remote_dependencies.deps',
      deps,
      'platform',
      platform,
      'ze_dependencies',
      ze_dependencies
    );

    const resolution_errors: Array<{ dep: ZeDependencyPair; error: unknown }> = [];

    const tasks = deps.map(async (dep) => {
      const [app_name, project_name, org_name] = dep.name.split('.', 3);
      const ze_dependency = ze_dependencies?.[dep.name];
      const [ze_app_name, ze_project_name, ze_org_name] =
        ze_dependency?.app_uid?.split('.') ?? [];
      // Key might be only the app name
      const dep_application_uid = createApplicationUid({
        org: ze_org_name ?? org_name ?? this.gitProperties.app.org,
        project: ze_project_name ?? project_name ?? this.gitProperties.app.project,
        name: ze_app_name ?? app_name,
      });

      // if default url is url - set as default, if not use app remote_host as default
      // if default url is not url - send it as a semver to deps resolution

      // `${target}` is expanded for the resolver only: adapters match the resolved
      // dependency to its declaration by the selector as written.
      const selector = ze_dependency?.version ?? dep.version;
      const requested = applyTargetPlaceholder(selector, platform);
      const tuple = await ZeUtils.PromiseTuple(
        withAvailableEngineRequestIdentity(this, () =>
          resolve_remote_dependency({
            application_uid: dep_application_uid,
            version: requested,
            platform,
            build_context,
            dependencyUrlMode: this.zephyrConfig.dependencyUrlMode,
          })
        )
      );

      // If you couldn't resolve remote dependency, skip replacing it
      if (!ZeUtils.isSuccessTuple(tuple)) {
        ze_log.remotes(
          `Failed to resolve remote dependency: ${dep.name}@${dep.version}`,
          'skipping...'
        );
        resolution_errors.push({ dep, error: tuple[0] });
        return null;
      }

      ze_log.remotes(`Resolved dependency: ${tuple[1].default_url}`);

      const label_fallback = describeLabelFallback({
        dependency: dep.name,
        selector: requested,
        declared: ze_dependency !== undefined,
        target: platform,
        resolved: tuple[1],
      });
      if (label_fallback) {
        logFn('warn', label_fallback, 'build:warn:dependency_resolution');
      }

      if (dep.name === tuple[1].name) {
        return tuple[1].version === requested && requested !== selector
          ? Object.assign({}, tuple[1], { version: selector })
          : tuple[1];
      }

      return Object.assign({ library_type: defaultLibraryType }, tuple[1], {
        name: dep.name,
        version: dep.version,
      });
    });

    const resolution_results = await Promise.all(tasks);

    // If there are resolution errors, log it with summary
    if (resolution_errors.length > 0) {
      const logger = await this.logger;
      const errorSummary = resolution_errors
        .map(({ dep, error }) => {
          const errorMessage = ZephyrError.is(error)
            ? `Error code: ${error.code}`
            : `Unknown error`;
          const version =
            ZephyrError.is(error) && error.template && 'version' in error.template
              ? (error.template.version as string)
              : dep.version;
          return `  - ${dep.name}@${version} -> ${errorMessage}`;
        })
        .join('\n');

      logger({
        level: 'warn',
        action: 'build:error:dependency_resolution',
        data: {
          failed_count: resolution_errors.length,
          dependencies: resolution_errors.map(({ dep, error }) => ({
            name: dep.name,
            version: dep.version,
            error_code: ZephyrError.is(error) ? error.code : null,
          })),
        },
        message: `Failed to resolve remote dependencies:
${errorSummary}\n
More information on remote dependency resolution please check:
https://docs.zephyr-cloud.io/features/remote-dependencies`,
      });
    }

    // A remote that does not exist is skipped, so a host can build before its remote.
    // An unreachable Zephyr is different: the remote may exist, and ZE_FAIL_BUILD=true
    // means a Zephyr failure must stop the build instead of shipping unresolved remotes.
    if (shouldFailBuild(options)) {
      const outage = resolution_errors.find(({ error }) =>
        isZephyrUnreachableError(error)
      );
      if (outage) throw outage.error;
    }

    this.federated_dependencies = resolution_results.filter(
      is_zephyr_resolved_dependency
    );

    // Log resolved remotes for build visibility
    if (this.federated_dependencies.length > 0) {
      const remotesList = this.federated_dependencies
        .map((dep) => `  ${dep.name} → ${dep.remote_entry_url}`)
        .join('\n');
      logFn('info', `Resolved remotes:\n${remotesList}`);
    }

    return this.federated_dependencies;
  }

  async start_new_build(): Promise<void> {
    ze_log.init('Starting new build');
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const ze = this;
    ze.build_start_time = Date.now();

    if (ze.build_id && ze.snapshotId && (await ze.build_id) && (await ze.snapshotId)) {
      ze_log.init('Skip: creating new build because no assets was uploaded');
      return;
    }

    const application_uid = ze.application_uid;
    // The requests that create a build carry who is building but no build ID: `build_id`
    // still holds the previous generation's. The scope is entered synchronously so these
    // requests keep starting alongside the application configuration request.
    const builderIdentity = engineBuilderIdentity(ze);

    ze_log.init('Initializing: loading of hash list');
    const hashList = withRequestIdentity(builderIdentity, () =>
      get_hash_list(application_uid)
    );
    ze.hash_list = hashList;
    hashList
      .then((hash_set) => {
        // A failed generation may be reset while this optimization is still in flight.
        // Never let its late result contaminate a newer generation.
        if (ze.hash_list === hashList) {
          ze.resolved_hash_list = hash_set;
          ze_log.app(`Loaded: hash list with ${hash_set.hash_set.size} entries`);
        }
      })
      .catch((err) => ze_log.app(`Failed to get hash list: ${err}`));

    ze_log.init('Initializing: loading of build id');
    const buildId = withRequestIdentity(builderIdentity, () =>
      getBuildId(application_uid)
    );
    ze.build_id = buildId;
    buildId
      .then((buildId) => ze_log.app(`Loaded build id "${buildId}"`))
      .catch((err) => ze_log.app(`Failed to get build id: ${err}`));

    // The logger carries a build ID and must therefore be recreated per generation.
    // Chaining it directly to its prerequisites propagates rejection to every waiter;
    // a resolve-only deferred promise would remain pending forever on either failure.
    ze_log.init('Initializing: logger');
    const initializedLogger = Promise.all([ze.application_configuration, buildId]).then(
      (record) => {
        const resolvedBuildId = record[1];
        ze_log.init('Initialized: application configuration, build id and hash list');

        return logger({
          application_uid,
          buildId: resolvedBuildId,
          git: ze.gitProperties.git,
          context: () => engineLogContext(ze),
        });
      }
    );
    ze.logger = initializedLogger;
    ze.build_failure_reported = false;

    // snapshotId is a flat version of application_uid and build_id
    const snapshotId = Promise.all([ze.application_configuration, buildId]).then(
      (record) =>
        flatCreateSnapshotId({
          ...ze.applicationProperties,
          buildId: record[1],
          username: record[0].username,
        })
    );
    ze.snapshotId = snapshotId;

    try {
      // Build identity is required state, unlike the best-effort hash-list cache. Do not
      // report a usable engine/generation until all identity-dependent awaiters settle.
      await Promise.all([initializedLogger, snapshotId]);
    } catch (error: unknown) {
      if (ze.build_id === buildId) {
        resetBuildState(ze);
      }
      throw error;
    }
  }

  async build_finished(): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const zephyr_engine = this;
    try {
      const logger = await zephyr_engine.logger;
      const zeStart = zephyr_engine.build_start_time;
      const buildStatsTime = zephyr_engine.build_stats_time;
      const versionUrl = zephyr_engine.version_url;
      const targetUrls = zephyr_engine.target_urls;
      const pendingPublication = zephyr_engine.pending_publication_id;
      const pendingApprovals = zephyr_engine.pending_approvals;
      const dependencies = zephyr_engine.federated_dependencies;

      const if_target_is_react_native =
        zephyr_engine.env.target === 'ios' || zephyr_engine.env.target === 'android';

      const buildEnv = resolveBuildEnv(
        zephyr_engine.zephyrConfig,
        zephyr_engine.env.target ?? 'web'
      );
      if (buildEnv) {
        logger({
          level: 'info',
          action: 'build:info:env',
          ignore: true,
          message: `Using build env: ${cyanBright(buildEnv.name)} (from ${buildEnv.source})`,
        });
      }

      if (pendingPublication) {
        logger({
          level: 'info',
          action: 'deploy:pending',
          message:
            'Publication pending. Zephyr queued a retry. Check the version in Zephyr before using it.',
        });
      } else if (zeStart && versionUrl) {
        if (dependencies && dependencies.length > 0) {
          logger({
            level: 'info',
            action: 'build:info:user',
            ignore: true,
            message: if_target_is_react_native
              ? `Resolved zephyr dependencies: ${dependencies
                  .map((dep) => dep.name)
                  .join(', ')} for platform: ${zephyr_engine.env.target}`
              : `Resolved zephyr dependencies: ${dependencies
                  .map((dep) => dep.name)
                  .join(', ')}`,
          });
        }

        const deployDurationMs = Date.now() - zeStart;
        logger({
          level: 'trace',
          action: 'deploy:url',
          data: { outcome: 'deployed', duration_ms: deployDurationMs, url: versionUrl },
          message: `Deployed to ${cyanBright('Zephyr')}'s edge in ${yellow(
            `${deployDurationMs}`
          )}ms.\n\n${cyanBright(versionUrl)}`,
        });
      }

      if (!pendingPublication && targetUrls?.length && buildStatsTime) {
        logger({
          level: 'trace',
          action: 'deploy:url',
          data: {
            duration_ms: buildStatsTime,
            targets_count: targetUrls.length,
            urls: targetUrls,
          },
          message: `\nUpdated ${greenBright(targetUrls.length.toString())} targets in ${yellow(buildStatsTime?.toString())}ms\n- ${targetUrls.join('\n- ')}`,
        });
      }

      // The upload succeeded, so the build passes; the developer gets the link to ask
      // for approval (ZephyrCloudIO/zephyr-cloud-io#4849).
      const pendingCount =
        (pendingApprovals?.entries.length ?? 0) + (pendingApprovals?.unreadable ?? 0);
      if (pendingApprovals && pendingCount) {
        const mayBePublic = mayBePublicCiLog();
        const block = mayBePublic
          ? PUBLIC_PENDING_APPROVAL
          : formatPendingApprovals(
              zephyr_engine.applicationProperties.name,
              pendingApprovals
            );
        logger({
          level: 'info',
          action: 'deploy:pending',
          data: {
            pending_count: pendingCount,
            request_ids: pendingApprovals.entries.map((entry) => entry.requestId),
          },
          message: `\n${block}`,
        });
        writePendingStepSummary(
          zephyr_engine.applicationProperties.name,
          pendingApprovals,
          mayBePublic
        );
      }

      // The final URL is the event most worth keeping; don't let the process exit first.
      await logger.flush?.();
    } finally {
      resetBuildState(this);
    }
  }

  /**
   * Discard every value owned by a failed/aborted logical build generation.
   *
   * With an `error`, it also reports `build:failed` for the active build (once per
   * build). The reset happens synchronously; the returned promise only waits, briefly,
   * for log delivery and never rejects, so callers may ignore it.
   */
  build_failed(error?: unknown): Promise<void> {
    let reported: Promise<void>;
    try {
      // Runs before the reset: it needs to know whether this build is still active.
      reported = reportBuildFailure(this, error);
    } catch {
      reported = Promise.resolve();
    }
    resetBuildState(this);
    return reported;
  }

  /**
   * Upload one sealed logical build. This method does not finish or reset the build;
   * callers must invoke build_finished explicitly (normally as
   * ApplicationContext.finish).
   */
  async upload_assets(props: {
    assetsMap: ZeBuildAssetsMap;
    buildStats: ZephyrBuildStats;
    mfConfig?: Pick<ZephyrPluginOptions, 'mfConfig'>['mfConfig'];
    mfConfigs?: Pick<ZephyrPluginOptions, 'mfConfigs'>['mfConfigs'];
    // SSR-specific parameter
    snapshotType?: 'csr' | 'ssr';
    entrypoint?: string;
    hooks?: ZephyrBuildHooks;
  }): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const zephyr_engine = this;
    try {
      ze_log.upload('Initializing: upload assets');
      const {
        assetsMap: providedAssetsMap,
        buildStats,
        mfConfig,
        mfConfigs,
        snapshotType,
        entrypoint,
      } = props;
      const target = zephyr_engine.env?.target ?? 'web';
      assertZephyrBuildTarget(target, 'ZephyrEngine.env.target');
      // BuildSession publications are immutable. Preserve the legacy mutation behavior for
      // direct adapter maps while accepting sealed maps without throwing.
      const assetsMap = Object.isFrozen(providedAssetsMap)
        ? { ...providedAssetsMap }
        : providedAssetsMap;

      // Build an index before looking for the manifest so two inputs can never silently
      // publish to the same normalized snapshot path.
      const assetsByPath = indexAssetsBySnapshotPath(assetsMap);

      // Reuse a manifest emitted by a bundler rather than generating a second asset at
      // the same snapshot path.
      const emittedManifest = assetsByPath.get(ZEPHYR_MANIFEST_FILENAME);
      if (!emittedManifest) {
        const manifest = {
          filepath: ZEPHYR_MANIFEST_FILENAME,
          content: createManifestContent(zephyr_engine.federated_dependencies ?? []),
        };
        const manifestAsset = zeBuildAssets(manifest);
        if (assetsMap[manifestAsset.hash]) {
          throw new ZephyrError(ZeErrors.ERR_DEPLOY_LOCAL_BUILD, {
            message:
              `Generated ${ZEPHYR_MANIFEST_FILENAME} hash ${manifestAsset.hash} ` +
              'collides with an existing asset map entry.',
          });
        }
        assetsMap[manifestAsset.hash] = manifestAsset;
      }

      if (!zephyr_engine.application_uid || !zephyr_engine.build_id) {
        throw new ZephyrError(ZeErrors.ERR_DEPLOY_LOCAL_BUILD, {
          message:
            'ZephyrEngine cannot upload before application_uid and build_id are initialized.',
        });
      }

      await zephyr_engine.build_id;
      let hash_set = zephyr_engine.resolved_hash_list;
      if (!hash_set && zephyr_engine.hash_list) {
        try {
          hash_set = await zephyr_engine.hash_list;
          zephyr_engine.resolved_hash_list = hash_set;
        } catch (error) {
          // Hash-list lookup is an optimization. A transient cache/API failure must not
          // publish against an incomplete set; upload every asset instead.
          ze_log.upload(`Failed to load hash list; uploading all assets: ${error}`);
          hash_set = { hash_set: new Set() };
        }
      }

      const missingAssets = get_missing_assets({
        assetsMap,
        hash_set: hash_set ?? { hash_set: new Set() },
      });

      // upload data
      const snapshot = await createSnapshot(zephyr_engine, {
        assets: assetsMap,
        mfConfig,
        mfConfigs,
        snapshotType,
        entrypoint,
      });

      const waitForCompletion = !!process.env['ZE_WAIT_FOR_DEPLOYMENTS']?.trim();

      if (waitForCompletion) {
        const logger = await this.logger;

        logger({
          action: 'deploy:wait',
          level: 'info',
          message: `Waiting for deployment to complete...`,
        });
      }

      const upload_options: UploadOptions = {
        snapshot,
        getDashData: (engine) => {
          const dash_data =
            buildStats.ze_envs || buildStats.ze_envs_hash
              ? buildStats
              : {
                  ...buildStats,
                  ze_envs: (engine || zephyr_engine).ze_env_vars || undefined,
                  ze_envs_hash: (engine || zephyr_engine).ze_env_vars_hash || undefined,
                };

          return {
            ...dash_data,
            builder: dash_data.builder ?? zephyr_engine.builder,
            plugin_version: dash_data.plugin_version ?? getZephyrAgentVersion(),
            worker_version:
              dash_data.worker_version ?? zephyr_engine.worker_version ?? undefined,
            waitForCompletion,
          };
        },
        assets: {
          assetsMap,
          missingAssets,
        },
      };

      // upload
      const platform = (await zephyr_engine.application_configuration).PLATFORM;
      const strategy = getUploadStrategy(platform);
      // Every Zephyr request of the upload carries this build's identity.
      const versionUrl = await withEngineRequestIdentity(zephyr_engine, () =>
        strategy(zephyr_engine, upload_options)
      );

      // A snapshot URL exists before the edge has necessarily published it.
      if (zephyr_engine.pending_publication_id) {
        zephyr_engine.version_url = null;
        return;
      }
      zephyr_engine.version_url = versionUrl;

      const application_uid = zephyr_engine.application_uid;
      await setAppDeployResult(application_uid, {
        urls: [zephyr_engine.version_url],
        snapshot,
      });

      // Call deployment hook if provided
      if (props.hooks?.onDeployComplete && zephyr_engine.version_url) {
        try {
          const snapshotId = await zephyr_engine.snapshotId;
          const deploymentInfo: DeploymentInfo = {
            url: zephyr_engine.version_url,
            skippedFiles: (zephyr_engine.skipped_files ?? []).map((file) => ({
              ...file,
            })),
            snapshotId,
            snapshot,
            federatedDependencies: zephyr_engine.federated_dependencies || [],
            buildStats: upload_options.getDashData(zephyr_engine),
          };

          await props.hooks.onDeployComplete(deploymentInfo);
        } catch (error: unknown) {
          // Log hook errors but don't fail the build
          ze_log.upload('Warning: deployment hook failed', error);
        }
      }
    } catch (error: unknown) {
      await zephyr_engine.build_failed(error);
      throw error;
    }
  }
}

/**
 * Index output by its portable snapshot path without rewriting an asset's path, hash,
 * size, metadata, or bytes.
 */
function indexAssetsBySnapshotPath(
  assetsMap: ZeBuildAssetsMap
): Map<string, ZeBuildAsset> {
  const assetsByPath = new Map<string, ZeBuildAsset>();

  for (const asset of Object.values(assetsMap)) {
    const canonicalPath = asset.path.replaceAll('\\', '/');
    const existing = assetsByPath.get(canonicalPath);
    if (existing) {
      throw new ZephyrError(ZeErrors.ERR_DEPLOY_LOCAL_BUILD, {
        message:
          `Ambiguous asset path "${canonicalPath}": ` +
          `${existing.hash} and ${asset.hash} would publish to the same location.`,
      });
    }
    assetsByPath.set(canonicalPath, asset);
  }

  return assetsByPath;
}

function resetBuildState(zephyr_engine: ZephyrEngine): void {
  zephyr_engine.build_id = null;
  zephyr_engine.snapshotId = null;
  zephyr_engine.hash_list = null;
  zephyr_engine.resolved_hash_list = null;
  zephyr_engine.version_url = null;
  zephyr_engine.target_urls = null;
  zephyr_engine.pending_publication_id = null;
  zephyr_engine.pending_approvals = null;
  zephyr_engine.skipped_files = undefined;
  zephyr_engine.build_start_time = null;
  zephyr_engine.build_stats_time = null;
  zephyr_engine.snapshot_with_envs = null;
  zephyr_engine.ze_env_vars = null;
  zephyr_engine.ze_env_vars_hash = null;
  zephyr_engine.worker_version = null;
}

function createEngineEnv(ze: ZephyrEngine): ZephyrEngine['env'] {
  return {
    isCI,
    target: 'web',
    ssr: false,
    // Adapters assign `target` after `create`; resolving on read labels the build for
    // the target it is actually built for, in build stats, the resolver and logs alike.
    get env() {
      return resolveBuildEnv(ze.zephyrConfig, this.target ?? 'web')?.name;
    },
  };
}

function mut_zephyr_app_uid(ze: ZephyrEngine): void {
  ze.applicationProperties = {
    org: ze.gitProperties.app.org,
    project: ze.gitProperties.app.project,
    name: ze.zephyrConfig.appName ?? ze.npmProperties.name,
    version: ze.npmProperties.version,
  };
  ze.application_uid = createApplicationUid(ze.applicationProperties);
}

export interface UploadOptions {
  snapshot: Snapshot;
  assets: {
    assetsMap: ZeBuildAssetsMap;
    missingAssets: ZeBuildAsset[];
  };
  getDashData: (zephyr_engine?: ZephyrEngine) => ZephyrBuildStats;
}

export interface ZephyrDependencies {
  [key: string]: string;
}

export function readPackageJson(
  root: string,
  zephyrConfig: ResolvedZephyrConfig = getZephyrConfig(root)
): {
  zephyrDependencies?: ZephyrDependencies;
} {
  const packageJsonPath = join(root, 'package.json');
  const packageJsonContent = existsSync(packageJsonPath)
    ? readFileSync(packageJsonPath, 'utf-8')
    : '{}';
  const packageJson = JSON.parse(packageJsonContent) as {
    zephyrDependencies?: ZephyrDependencies;
    ['zephyr:dependencies']?: ZephyrDependencies;
  };
  const zephyrDependencies = mergeRemoteDependencies(
    packageJson.zephyrDependencies ?? packageJson['zephyr:dependencies'],
    zephyrConfig
  );

  return zephyrDependencies ? { ...packageJson, zephyrDependencies } : packageJson;
}
