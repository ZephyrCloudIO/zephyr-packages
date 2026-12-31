import {
  ApplicationContext,
  normalizeBasePath,
  ZeErrors,
  ZephyrError,
  type BuildParticipant,
  type BuildSession,
  type BuildContribution,
  type ZeBuildAssetsMap,
  type ZephyrBuildHooks,
  type ZephyrEngine,
} from 'zephyr-agent';
import type {
  ZephyrBuildStats,
  ZephyrModuleFederationConfig,
} from 'zephyr-edge-contract';
import { statSync, type Stats } from 'node:fs';
import * as path from 'node:path';
import {
  getLegacyModuleFederationConfig,
  mergeModuleFederationBuildMetadata,
  mergeModuleFederationConfigs,
} from './federation-config-metadata';

/** The paths that the bundler watches. It uses build dependencies only for its cache. */
export interface XPackParticipantDependencyPaths {
  fileDependencies: readonly string[];
  contextDependencies: readonly string[];
  missingDependencies: readonly string[];
}

export interface XPackBuildContribution {
  participant: string;
  /** Compiler-local watch generation. All coordinated compilers start at zero. */
  generation?: number;
  assetsMap: ZeBuildAssetsMap;
  buildStats: ZephyrBuildStats;
  /** Every serializable MF config emitted by this compiler. */
  mfConfigs?: ZephyrModuleFederationConfig[];
  hooks?: ZephyrBuildHooks;
  dependencyPaths?: XPackParticipantDependencyPaths;
}

export interface XPackBuildCoordinatorOptions {
  snapshotType?: 'csr' | 'ssr';
  entrypoint?: string;
}

interface ContributionMetadata {
  buildStats: ZephyrBuildStats;
  mfConfigs?: ZephyrModuleFederationConfig[];
  hooks?: ZephyrBuildHooks;
  dependencyPaths?: XPackParticipantDependencyPaths;
}

export interface XPackBuildParticipant extends BuildParticipant {
  /** Participant names this compiler depends on in the MultiCompiler graph. */
  dependencies?: readonly string[];
}

type MfConfigs = ZephyrModuleFederationConfig[];

function xpackError(message: string): Error {
  return new ZephyrError(ZeErrors.ERR_DEPLOY_LOCAL_BUILD, { message });
}

function normalizedDependencyPath(value: string): string {
  return path.resolve(value);
}

function isWithinDirectory(filePath: string, directory: string): boolean {
  const relative = path.relative(directory, filePath);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function dependencyPathsInclude(
  dependencies: XPackParticipantDependencyPaths,
  invalidatedPath: string
): boolean {
  const exactDependencies = [
    ...dependencies.fileDependencies,
    ...dependencies.missingDependencies,
  ];
  if (
    exactDependencies.some(
      (dependency) => normalizedDependencyPath(dependency) === invalidatedPath
    )
  ) {
    return true;
  }
  return dependencies.contextDependencies.some((dependency) =>
    isWithinDirectory(invalidatedPath, normalizedDependencyPath(dependency))
  );
}

function mergeUnique<T>(values: readonly (readonly T[] | undefined)[]): T[] {
  const merged: T[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    for (const item of value ?? []) {
      const key = JSON.stringify(item);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
      }
    }
  }
  return merged;
}

function mergeBuildStats(stats: readonly ZephyrBuildStats[]): ZephyrBuildStats {
  const [base, ...rest] = stats;
  if (!base) {
    throw xpackError('Cannot publish an xpack build without build statistics');
  }
  if (rest.length === 0) {
    return base;
  }

  return {
    ...base,
    modules: mergeUnique(stats.map((item) => item.modules)),
    consumes: mergeUnique(stats.map((item) => item.consumes)),
    overrides: mergeUnique(stats.map((item) => item.overrides)),
    remotes: [...new Set(stats.flatMap((item) => item.remotes ?? []))],
    federation: mergeModuleFederationBuildMetadata(stats.map((item) => item.federation)),
  };
}

function refreshBuildStatsIdentity(
  stats: ZephyrBuildStats,
  { version, buildId }: { version: string; buildId: string }
): ZephyrBuildStats {
  return { ...stats, version, app: { ...stats.app, buildId } };
}

function mergeMfConfigs(
  configs: readonly (MfConfigs | undefined)[]
): MfConfigs | undefined {
  const merged = mergeModuleFederationConfigs(configs);
  return merged.length > 0 ? merged : undefined;
}

/**
 * A server compiler commonly builds a Node copy of a client container (the federation
 * plugin derives it with a CommonJS library and Node runtime plugins). Both ship in the
 * same snapshot under their own asset prefixes, but the client config is the container's
 * one description; only server-only containers keep their server metadata.
 */
function describeContainersOnce(
  contributions: readonly BuildContribution<ContributionMetadata>[],
  serverParticipants: ReadonlySet<string>
): ContributionMetadata[] {
  const clientContainers = new Set<string>();
  for (const { participant, data } of contributions) {
    if (!data || serverParticipants.has(participant)) continue;
    for (const { name } of [
      ...(data.mfConfigs ?? []),
      ...(data.buildStats.federation ?? []),
    ]) {
      if (name) clientContainers.add(name);
    }
  }
  const isClientContainer = ({ name }: { name?: string }) =>
    !!name && clientContainers.has(name);

  return contributions.flatMap(({ participant, data }) => {
    if (!data) return [];
    if (!serverParticipants.has(participant) || clientContainers.size === 0) {
      return [data];
    }
    return [
      {
        ...data,
        mfConfigs: data.mfConfigs?.filter((config) => !isClientContainer(config)),
        buildStats: data.buildStats.federation
          ? {
              ...data.buildStats,
              federation: data.buildStats.federation.filter(
                (entry) => !isClientContainer(entry)
              ),
            }
          : data.buildStats,
      },
    ];
  });
}

function resolveServerEntrypoint(
  assetsMap: ZeBuildAssetsMap,
  configuredEntrypoint: string | undefined
): string | undefined {
  if (configuredEntrypoint) {
    const normalized = configuredEntrypoint.replace(/\\/g, '/').replace(/^\.?\/+/, '');
    const segments = normalized
      .split('/')
      .filter((segment) => segment && segment !== '.');
    if (!normalized || segments.length === 0 || segments.includes('..')) {
      throw xpackError(
        `XPack server entrypoint must be inside the snapshot: "${configuredEntrypoint}"`
      );
    }
    return segments.join('/');
  }
  const paths = new Set(Object.values(assetsMap).map((asset) => asset.path));
  const preferred = [
    'server/index.js',
    'server/index.mjs',
    'server/index.cjs',
    'ssr/index.js',
    'ssr/index.mjs',
    'ssr/index.cjs',
    'index.js',
    'index.mjs',
    'index.cjs',
  ];
  return (
    preferred.find((candidate) => paths.has(candidate)) ??
    [...paths].find((candidate) => /(^|\/)(server|index)\.(mjs|cjs|js)$/.test(candidate))
  );
}

interface ActiveXPackBuild {
  logicalGeneration: number;
  session: BuildSession<ContributionMetadata>;
  dirtyParticipants: Set<string>;
  startedParticipants: Set<string>;
  contributions: Map<string, XPackBuildContribution>;
  invalidationKeys: Set<string>;
  /** The build cannot publish because a participant has compile errors. */
  hasCompileErrors: boolean;
}

interface DetachedCompilation {
  startedAt: number;
  outdated: boolean;
}

function readStats(file: string): Stats | undefined {
  try {
    return statSync(file, { throwIfNoEntry: false });
  } catch {
    // A file that cannot be read gives no evidence of a change.
    return undefined;
  }
}

/**
 * Whether a file changed after the compilation started. The compilation can contain the
 * old source, and the watcher of the bundler starts a new one. The dependencies can
 * contain directories. Ignore them: the output of a sibling changes a directory, but it
 * does not start a new compilation.
 */
function hasNewerSources(
  dependencies: XPackParticipantDependencyPaths,
  startedAt: number
): boolean {
  return [...dependencies.fileDependencies, ...dependencies.missingDependencies].some(
    (file) => {
      const stats = readStats(file);
      return !!stats?.isFile() && Math.floor(stats.mtimeMs) > startedAt;
    }
  );
}

interface LocalGenerationState {
  startedAt: number;
  localGeneration: number;
  logicalGeneration: number;
}

/** One logical publication shared by Rspack/Webpack child compilers. */
export class XPackBuildCoordinator {
  private readonly engine: ZephyrEngine;
  private readonly context: ApplicationContext<ContributionMetadata>;
  private readonly participants: readonly BuildParticipant[];
  private readonly participantNames: Set<string>;
  private readonly dependents = new Map<string, Set<string>>();
  private readonly lastSuccessful = new Map<string, XPackBuildContribution>();
  /**
   * Current output that no snapshot contains yet, because the build it was compiled for
   * did not publish. The bundler does not compile this participant again when only
   * another participant changes, so the next build must use this output.
   */
  private readonly heldContributions = new Map<string, XPackBuildContribution>();
  /**
   * Participants that still compiled when a sibling failed or replaced their build. Their
   * output joins the build that is active when they finish, unless it is outdated then.
   */
  private readonly detachedParticipants = new Map<string, DetachedCompilation>();
  /** Participants with a changed source file. The bundler will compile them again. */
  private readonly queuedParticipants = new Set<string>();
  private readonly localGenerations = new Map<string, LocalGenerationState>();
  private readonly rejectedLocalGenerations = new Map<string, Map<number, unknown>>();
  private readonly pendingRecoveryParticipants = new Set<string>();
  private readonly participantBaseHrefs = new Map<string, string>();
  private readonly preparationPromises = new Map<number, Promise<void>>();
  private applicationBaseHref: string | undefined;
  private activeBuild: ActiveXPackBuild | undefined;
  private nextLogicalGeneration = 0;

  constructor(
    engine: ZephyrEngine,
    participants: readonly XPackBuildParticipant[],
    options: XPackBuildCoordinatorOptions = {}
  ) {
    this.engine = engine;
    this.participants = participants;
    this.participantNames = new Set(participants.map(({ name }) => name));
    for (const { name } of participants) this.dependents.set(name, new Set());
    for (const participant of participants) {
      for (const dependency of participant.dependencies ?? []) {
        this.assertParticipant(dependency);
        this.dependents.get(dependency)?.add(participant.name);
      }
    }
    const serverParticipants = new Set(
      participants.filter(({ role }) => role === 'server').map(({ name }) => name)
    );
    this.context = new ApplicationContext<ContributionMetadata>({
      applicationUid: engine.application_uid,
      prepare: ({ generation }) => this.prepareLogicalGeneration(generation),
      publish: async (publication) => {
        const metadata = describeContainersOnce(
          publication.contributions,
          serverParticipants
        );
        const entrypoint =
          options.snapshotType === 'ssr'
            ? resolveServerEntrypoint(publication.assetsMap, options.entrypoint)
            : options.entrypoint;
        if (options.snapshotType === 'ssr' && !entrypoint) {
          throw xpackError(
            'Could not infer the server entrypoint for a coordinated xpack build'
          );
        }
        if (
          options.snapshotType === 'ssr' &&
          entrypoint &&
          !Object.values(publication.assetsMap).some((asset) => asset.path === entrypoint)
        ) {
          throw xpackError(
            `Coordinated xpack server entrypoint "${entrypoint}" was not emitted`
          );
        }
        const mfConfigs = mergeMfConfigs(metadata.map((item) => item.mfConfigs));
        const mergedStats = mergeBuildStats(metadata.map((item) => item.buildStats));
        // A participant can compute its stats before this build has an identity, when a
        // sibling had compile errors at that time. The engine has the final identity.
        const buildStats = refreshBuildStatsIdentity(mergedStats, {
          version: (await engine.snapshotId) ?? mergedStats.version,
          buildId: (await engine.build_id) ?? mergedStats.app.buildId,
        });
        await engine.upload_assets({
          assetsMap: publication.assetsMap,
          buildStats,
          mfConfig: getLegacyModuleFederationConfig(mfConfigs),
          mfConfigs,
          hooks: metadata.find((item) => item.hooks)?.hooks,
          snapshotType: options.snapshotType,
          entrypoint,
        });
      },
      finish: async ({ identity }) => {
        try {
          await engine.build_finished();
        } finally {
          this.preparationPromises.delete(identity.generation);
        }
      },
      onFailure: (identity, error) => {
        this.preparationPromises.delete(identity.generation);
        // Report the code of the skip (ZE20024), not the wrapper of the session.
        const reported = this.activeBuild?.hasCompileErrors ? error.cause : error;
        void engine.build_failed(reported);
      },
    });
  }

  /**
   * Select one application-wide snapshot base for every coordinated compiler. Root-like
   * and missing values normalize to the empty base; conflicting child bases fail before
   * compilation can publish a snapshot with paths from the last-applied plugin.
   */
  registerParticipantBaseHref(
    participant: string,
    baseHref: string | null | undefined
  ): void {
    this.assertParticipant(participant);
    const normalizedBaseHref = normalizeBasePath(baseHref);
    const existingParticipantBase = this.participantBaseHrefs.get(participant);
    if (
      this.participantBaseHrefs.has(participant) &&
      existingParticipantBase !== normalizedBaseHref
    ) {
      throw xpackError(
        `Coordinated xpack participant "${participant}" registered conflicting application bases ` +
          `"${existingParticipantBase}" and "${normalizedBaseHref}"`
      );
    }

    if (
      this.applicationBaseHref !== undefined &&
      this.applicationBaseHref !== normalizedBaseHref
    ) {
      const [existingParticipant] = this.participantBaseHrefs.entries().next().value ?? [
        'another participant',
      ];
      throw xpackError(
        `Coordinated xpack participants "${existingParticipant}" and "${participant}" ` +
          `use conflicting application bases "${this.applicationBaseHref}" and "${normalizedBaseHref}"`
      );
    }

    if (this.applicationBaseHref === undefined) {
      this.applicationBaseHref = normalizedBaseHref;
      this.engine.buildProperties.baseHref = normalizedBaseHref;
    }
    this.participantBaseHrefs.set(participant, normalizedBaseHref);
  }

  /**
   * Open one invalidation batch before its child compilers start. Webpack/Rspack may
   * execute children sequentially (`parallelism: 1`), so all invalidated participants
   * must enter the barrier before the first child is allowed to publish.
   */
  beginBatch(participants: readonly string[]): void {
    if (participants.length === 0) return;
    for (const participant of participants) this.assertParticipant(participant);
    this.openInvalidationBatch(participants[0], participants);
  }

  /**
   * Register a child invalidation using dependencies from the last complete build. The
   * first hook therefore marks every affected child before parallelism=1 can let one fast
   * compiler publish with another child's stale output.
   */
  invalidateParticipant(participant: string, filename?: string | null): void {
    this.assertParticipant(participant);
    const affected = this.resolveAffectedParticipants(participant, filename);
    const invalidationKey = filename?.trim()
      ? `path:${normalizedDependencyPath(filename)}`
      : 'unknown';
    this.openInvalidationBatch(participant, affected, invalidationKey);
  }

  /** Mark a child compiler dirty before its compilation starts. */
  beginParticipant(participant: string, localGeneration: number): void {
    this.assertParticipant(participant);
    if (!Number.isSafeInteger(localGeneration) || localGeneration < 0) {
      throw xpackError(
        `XPack local generation must be a non-negative safe integer, received ${localGeneration}`
      );
    }

    const rejected = this.rejectedLocalGenerations.get(participant);
    if (rejected?.has(localGeneration)) {
      const error = rejected.get(localGeneration);
      rejected.delete(localGeneration);
      throw error;
    }
    for (const rejectedGeneration of rejected?.keys() ?? []) {
      if (rejectedGeneration < localGeneration) rejected?.delete(rejectedGeneration);
    }

    const previous = this.localGenerations.get(participant);
    if (previous && localGeneration < previous.localGeneration) {
      throw xpackError(
        `Stale xpack generation ${localGeneration} for "${participant}"; latest is ${previous.localGeneration}`
      );
    }
    if (previous && localGeneration === previous.localGeneration) {
      if (
        this.activeBuild?.logicalGeneration === previous.logicalGeneration &&
        !this.activeBuild.session.isTerminal
      ) {
        if (!this.activeBuild.contributions.has(participant)) {
          this.activeBuild.dirtyParticipants.add(participant);
        }
        return;
      }
      throw xpackError(
        `Stale xpack generation ${localGeneration} for "${participant}" has already completed`
      );
    }

    const startedAt = Date.now();
    this.queuedParticipants.delete(participant);
    let active = this.activeBuild;
    if (active?.hasCompileErrors && !active.startedParticipants.has(participant)) {
      // A sibling of the broken compiler starts later in the same batch. Its output is
      // held for the build that follows the correction.
      this.pendingRecoveryParticipants.add(participant);
    } else if (!active || active.session.isTerminal) {
      active = this.createBuild();
    } else if (active.startedParticipants.has(participant)) {
      // The same child invalidated again before the pending logical build completed.
      // Supersede the incomplete generation rather than combining both outputs.
      const pendingParticipants = [...active.dirtyParticipants];
      active = this.createBuild();
      for (const pending of pendingParticipants) active.dirtyParticipants.add(pending);
    }

    if (active.hasCompileErrors) {
      this.detachedParticipants.set(participant, { startedAt, outdated: false });
    } else {
      this.detachedParticipants.delete(participant);
    }
    active.dirtyParticipants.add(participant);
    active.startedParticipants.add(participant);
    this.localGenerations.set(participant, {
      startedAt,
      localGeneration,
      logicalGeneration: active.logicalGeneration,
    });
  }

  /**
   * Allocate the Zephyr build identity before a participant derives versioned build
   * metadata. Publication also awaits this same single-flight promise.
   */
  async prepareParticipant(participant: string, localGeneration?: number): Promise<void> {
    for (;;) {
      const active = this.resolveParticipantBuild(participant, localGeneration);
      if (active.hasCompileErrors) return;
      await this.prepareLogicalGeneration(active.logicalGeneration);
      if (active === this.activeBuild) {
        if (active.hasCompileErrors || !active.session.isTerminal) return;
      } else if (this.detachedParticipants.has(participant)) {
        // A sibling superseded the build, but this output is still current.
        continue;
      }
      throw xpackError(
        `Stale xpack generation ${localGeneration ?? 'unknown'} for "${participant}"`
      );
    }
  }

  async contribute(contribution: XPackBuildContribution): Promise<boolean> {
    const detached = this.detachedParticipants.get(contribution.participant);
    const { dependencyPaths } = contribution;
    if (detached && !dependencyPaths) {
      // Without dependency metadata, nothing proves that this output is current.
      this.detachedParticipants.delete(contribution.participant);
    } else if (
      detached &&
      dependencyPaths &&
      (detached.outdated || hasNewerSources(dependencyPaths, detached.startedAt))
    ) {
      this.awaitRebuild(contribution);
      return false;
    }
    const active = this.resolveBuild(contribution);
    const { session } = active;
    if (active.hasCompileErrors) {
      this.pendingRecoveryParticipants.delete(contribution.participant);
      this.detachedParticipants.delete(contribution.participant);
      active.dirtyParticipants.delete(contribution.participant);
      active.contributions.set(contribution.participant, contribution);
      return false;
    }
    try {
      session.contribute({
        participant: contribution.participant,
        key: contribution.participant,
        assetsMap: contribution.assetsMap,
        data: {
          buildStats: contribution.buildStats,
          mfConfigs: contribution.mfConfigs,
          hooks: contribution.hooks,
          dependencyPaths: contribution.dependencyPaths,
        },
      });
      session.completeParticipant(contribution.participant);
      active.contributions.set(contribution.participant, contribution);
      active.dirtyParticipants.delete(contribution.participant);
      this.pendingRecoveryParticipants.delete(contribution.participant);
      this.detachedParticipants.delete(contribution.participant);
      return await this.publishIfReady(active);
    } catch (error) {
      this.rememberFailedBuild(active, error);
      if (!session.isTerminal) {
        session.fail(contribution.participant, error);
      }
      throw error;
    }
  }

  /** Fail and release the shared generation when a child never reaches contribution. */
  failParticipant(participant: string, error: unknown): void {
    this.assertParticipant(participant);
    const status = this.activeBuild?.session.status;
    if (status === 'failed' || status === 'aborted') return;
    const active =
      !this.activeBuild || this.activeBuild.session.isTerminal
        ? this.createBuild()
        : this.activeBuild;
    active.dirtyParticipants.add(participant);
    this.rememberFailedBuild(active, error);
    active.session.fail(participant, error);
  }

  /**
   * Fail the build of a participant that has compile errors. Its siblings are correct:
   * keep their output, so that a correction of this participant alone can publish a
   * complete snapshot.
   */
  skipParticipant(participant: string, error: unknown): void {
    this.assertParticipant(participant);
    let active = this.activeBuild;
    if (!active || (active.session.isTerminal && !active.hasCompileErrors)) {
      active = this.createBuild();
    }
    this.detachedParticipants.delete(participant);
    this.pendingRecoveryParticipants.add(participant);
    active.startedParticipants.add(participant);
    active.dirtyParticipants.add(participant);
    if (active.hasCompileErrors) return;

    active.hasCompileErrors = true;
    for (const name of active.dirtyParticipants) {
      this.pendingRecoveryParticipants.add(name);
      if (name !== participant) this.detachParticipant(active, name);
    }
    active.session.fail(participant, error);
  }

  /** Whether a participant compiles for this build now. */
  private isCompiling(build: ActiveXPackBuild | undefined, participant: string): boolean {
    return (
      !!build?.startedParticipants.has(participant) &&
      !build.contributions.has(participant) &&
      !build.session.isTerminal
    );
  }

  /** Let a participant that compiles now finish for a later build. */
  private detachParticipant(build: ActiveXPackBuild, participant: string): void {
    const startedAt = this.localGenerations.get(participant)?.startedAt;
    if (
      startedAt !== undefined &&
      this.isCompiling(build, participant) &&
      !this.detachedParticipants.has(participant)
    ) {
      this.detachedParticipants.set(participant, { startedAt, outdated: false });
    }
  }

  /** Drop outdated output. The build stays open for the compilation that replaces it. */
  private awaitRebuild(contribution: XPackBuildContribution): void {
    const { participant } = contribution;
    const active = this.resolveBuild(contribution);
    this.detachedParticipants.delete(participant);
    this.queuedParticipants.add(participant);
    this.pendingRecoveryParticipants.add(participant);
    active.dirtyParticipants.add(participant);
    active.startedParticipants.delete(participant);
  }

  private createBuild(): ActiveXPackBuild {
    const superseded = this.activeBuild;
    if (superseded && (!superseded.session.isTerminal || superseded.hasCompileErrors)) {
      for (const [name, contribution] of superseded.contributions) {
        this.heldContributions.set(name, contribution);
      }
    }
    // Read the state of the superseded build first: beginBuild() aborts its session.
    for (const name of superseded?.startedParticipants ?? []) {
      if (superseded) this.detachParticipant(superseded, name);
    }
    const logicalGeneration = this.nextLogicalGeneration++;
    const session = this.context.beginBuild({
      invocationId: 'xpack-multi-compiler',
      generation: logicalGeneration,
      participants: this.participants,
    });
    const active = {
      logicalGeneration,
      session,
      dirtyParticipants: new Set([
        ...this.pendingRecoveryParticipants,
        ...this.detachedParticipants.keys(),
        ...this.queuedParticipants,
      ]),
      startedParticipants: new Set<string>(),
      contributions: new Map<string, XPackBuildContribution>(),
      invalidationKeys: new Set<string>(),
      hasCompileErrors: false,
    };
    this.activeBuild = active;
    return active;
  }

  private resolveBuild(contribution: XPackBuildContribution): ActiveXPackBuild {
    return this.resolveParticipantBuild(
      contribution.participant,
      contribution.generation
    );
  }

  private resolveParticipantBuild(
    participant: string,
    localGeneration?: number
  ): ActiveXPackBuild {
    this.assertParticipant(participant);
    if (localGeneration !== undefined) {
      let localState = this.localGenerations.get(participant);
      if (!localState || localState.localGeneration !== localGeneration) {
        this.beginParticipant(participant, localGeneration);
        localState = this.localGenerations.get(participant);
      }
      const active = this.activeBuild;
      if (active && localState && this.detachedParticipants.has(participant)) {
        localState.logicalGeneration = active.logicalGeneration;
        active.startedParticipants.add(participant);
      }
      if (!active || localState?.logicalGeneration !== active.logicalGeneration) {
        throw xpackError(
          `Stale xpack generation ${localGeneration} for "${participant}"`
        );
      }
      return active;
    }

    let active = this.activeBuild;
    if (!active || active.session.isTerminal || active.contributions.has(participant)) {
      active = this.createBuild();
    }
    active.dirtyParticipants.add(participant);
    return active;
  }

  private prepareLogicalGeneration(logicalGeneration: number): Promise<void> {
    if (logicalGeneration === 0) {
      return Promise.resolve();
    }
    let preparation = this.preparationPromises.get(logicalGeneration);
    if (!preparation) {
      preparation = this.engine.start_new_build();
      this.preparationPromises.set(logicalGeneration, preparation);
    }
    return preparation;
  }

  private async publishIfReady(active: ActiveXPackBuild): Promise<boolean> {
    if (active !== this.activeBuild || active.dirtyParticipants.size > 0) {
      return false;
    }

    const currentBuildStats = active.contributions.values().next().value?.buildStats;
    if (!currentBuildStats) return false;

    for (const { name } of this.participants) {
      if (active.contributions.has(name)) continue;
      const previous = this.heldContributions.get(name) ?? this.lastSuccessful.get(name);
      if (!previous) return false;
      const carried = {
        ...previous,
        buildStats: refreshBuildStatsIdentity(previous.buildStats, {
          version: currentBuildStats.version,
          buildId: currentBuildStats.app.buildId,
        }),
      };
      active.session.contribute({
        participant: name,
        key: name,
        assetsMap: carried.assetsMap,
        data: {
          buildStats: carried.buildStats,
          mfConfigs: carried.mfConfigs,
          hooks: carried.hooks,
          dependencyPaths: carried.dependencyPaths,
        },
      });
      active.session.completeParticipant(name);
      active.contributions.set(name, carried);
    }

    if (!active.session.readiness.ready) return false;
    await active.session.publish();
    for (const contribution of active.session.seal().contributions) {
      if (!contribution.data) continue;
      this.lastSuccessful.set(contribution.participant, {
        participant: contribution.participant,
        assetsMap: contribution.assetsMap,
        buildStats: contribution.data.buildStats,
        mfConfigs: contribution.data.mfConfigs,
        hooks: contribution.data.hooks,
        dependencyPaths: contribution.data.dependencyPaths,
      });
    }
    for (const [name, contribution] of active.contributions) {
      // A newer build can hold newer output while this one publishes.
      if (
        this.activeBuild === active ||
        this.heldContributions.get(name) === contribution
      ) {
        this.heldContributions.delete(name);
      }
    }
    return true;
  }

  private rememberFailedBuild(active: ActiveXPackBuild, error: unknown): void {
    const affected = new Set([
      ...active.dirtyParticipants,
      ...active.startedParticipants,
    ]);
    for (const participant of affected) {
      this.pendingRecoveryParticipants.add(participant);
      const state = this.localGenerations.get(participant);
      const rejectedGeneration = active.startedParticipants.has(participant)
        ? state?.localGeneration
        : (state?.localGeneration ?? -1) + 1;
      if (rejectedGeneration === undefined) continue;
      let rejected = this.rejectedLocalGenerations.get(participant);
      if (!rejected) {
        rejected = new Map();
        this.rejectedLocalGenerations.set(participant, rejected);
      }
      rejected.set(rejectedGeneration, error);
    }
  }

  private openInvalidationBatch(
    originParticipant: string,
    affectedParticipants: Iterable<string>,
    invalidationKey?: string
  ): void {
    let active = this.activeBuild;
    const affected = [...affectedParticipants];
    const joinsExistingInvalidation =
      !!active && !!invalidationKey && active.invalidationKeys.has(invalidationKey);
    if (!active || active.session.isTerminal) {
      active = this.createBuild();
    } else if (active.startedParticipants.has(originParticipant)) {
      // A second invalidation for a child already compiling supersedes that logical
      // generation. A later hook from a different affected child stays in this batch.
      active = this.createBuild();
    } else if (
      !joinsExistingInvalidation &&
      affected.some((participant) => active?.contributions.has(participant))
    ) {
      // A different path invalidated output already contributed to this generation.
      active = this.createBuild();
    }
    if (invalidationKey) active.invalidationKeys.add(invalidationKey);
    for (const participant of affected) {
      this.assertParticipant(participant);
      if (joinsExistingInvalidation && active.contributions.has(participant)) continue;
      const detached = this.detachedParticipants.get(participant);
      if (detached) detached.outdated = true;
      active.dirtyParticipants.add(participant);
    }
    this.activeBuild = active;
  }

  private resolveAffectedParticipants(
    originParticipant: string,
    filename?: string | null
  ): Set<string> {
    const direct = new Set<string>([originParticipant]);
    this.queuedParticipants.add(originParticipant);
    this.addParticipantsUsing(filename?.trim() || undefined, direct);

    const affected = new Set(direct);
    const queue = [...direct];
    while (queue.length > 0) {
      const dependency = queue.shift();
      if (!dependency) continue;
      for (const dependent of this.dependents.get(dependency) ?? []) {
        if (affected.has(dependent)) continue;
        affected.add(dependent);
        queue.push(dependent);
        if (this.queuedParticipants.has(dependency)) {
          this.queuedParticipants.add(dependent);
        }
      }
    }
    return affected;
  }

  /**
   * Add the participants that use a path. webpack does not always know the path, for
   * example after `watching.invalidate()`. Then add the participants with newer sources:
   * the bundler does not compile the others again.
   */
  private addParticipantsUsing(
    filename: string | undefined,
    affected: Set<string>
  ): void {
    const invalidatedPath = filename && normalizedDependencyPath(filename);
    // Read the file: the change time of the bundler hook can be the detection time.
    const file = filename ? readStats(filename) : undefined;
    // webpack lists parent directories as file dependencies of each compiler. A change
    // in a directory does not prove that another compiler runs again.
    if (file && !file.isFile()) return;
    for (const participant of this.participantNames) {
      // A compiler that runs now reports its own invalidation when it finishes.
      if (
        this.detachedParticipants.has(participant) ||
        this.isCompiling(this.activeBuild, participant)
      ) {
        continue;
      }
      const dependencies = (
        this.activeBuild?.contributions.get(participant) ??
        this.heldContributions.get(participant) ??
        this.lastSuccessful.get(participant)
      )?.dependencyPaths;
      const startedAt = this.localGenerations.get(participant)?.startedAt;
      // Missing metadata makes a negative match unsafe. This occurs only before a
      // complete baseline or with an unsupported compiler.
      const hasMetadata = invalidatedPath || dependencies?.fileDependencies.length;
      if (!dependencies || !hasMetadata || startedAt === undefined) {
        affected.add(participant);
      } else if (
        invalidatedPath
          ? dependencyPathsInclude(dependencies, invalidatedPath) &&
            !(file && startedAt >= Math.floor(file.mtimeMs))
          : hasNewerSources(dependencies, startedAt)
      ) {
        affected.add(participant);
        this.queuedParticipants.add(participant);
      }
    }
  }

  private assertParticipant(participant: string): void {
    if (!this.participantNames.has(participant)) {
      throw xpackError(`Unknown coordinated xpack participant "${participant}"`);
    }
  }
}
