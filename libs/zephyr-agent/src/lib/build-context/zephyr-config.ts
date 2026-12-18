import { existsSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createJiti } from 'jiti';
import { ZeErrors, ZephyrError } from '../errors';
import { redactString } from '../security/redaction';
import { ZE_TARGET_PLACEHOLDER } from './ze-util-parse-ze-dependencies';

export type ZephyrDependencyUrlMode = 'selector' | 'version';

/**
 * Fields every integration accepts in `zephyr.config.*`. Integration-specific fields
 * (e.g. `embedRemotes`) are typed by the integration that acts on them and exported from
 * it; the loader below still parses and validates them. New user-facing options belong in
 * `zephyr.config.*`, not in `withZephyr(...)` parameters.
 */
export interface ZephyrConfig {
  /** Overrides the organization inferred from the Git remote. */
  org?: string;
  /** Overrides the project inferred from the Git remote. */
  project?: string;
  /** Overrides the application name read from package.json. */
  appName?: string;
  /** Adds to package.json zephyr:dependencies; config entries win by key. */
  remoteDependencies?: Record<string, string>;
  /** Chooses mutable selector URLs or immutable version URLs for resolved remotes. */
  dependencyUrlMode?: ZephyrDependencyUrlMode;
  /**
   * Tag or environment whose `zephyr-manifest.json` a native app reads at runtime, in
   * `zephyr:dependencies` selector syntax: `@production-${target}` for this app's own
   * label, `app@label` for another app's. Accepted by every integration; only the Metro
   * and Re.Pack plugins act on it. Their `withZephyr({ runtimeManifest })` option wins.
   */
  runtimeManifest?: string;
  /**
   * The config-file form of `ZE_ENV`: the Build Env of the upload, which a tag's Build
   * Env condition matches. It is not the name of an application environment. `${target}`
   * is replaced with the build target, so `production-${target}` gives an iOS build the
   * Build Env `production-ios`; other `${...}` placeholders are rejected. A non-empty
   * `ZE_ENV` wins over this field. Every upload gets it, from any machine or branch:
   * leave it `undefined` outside CI, or give the tag an `isCI` or branch condition, to
   * keep local builds out of the tag.
   */
  buildEnv?: string;
}

type NativeRemotePin = Readonly<{
  applicationUid: string;
  manifestUrl: string;
  manifestDigest: string;
  requirementsDigest: string;
}>;

type NativeRuntimeConfig = Readonly<{ capabilities?: readonly string[] }> &
  (
    | { readonly role: 'remote' }
    | {
        readonly role: 'shell';
        readonly shellRecord: string;
        readonly selection: Readonly<{
          origin: string;
          environmentId: string;
          remotes: Readonly<Record<string, NativeRemotePin>>;
        }>;
      }
  );

export type ResolvedZephyrConfig = Readonly<
  Omit<ZephyrConfig, 'remoteDependencies'> & {
    remoteDependencies?: Readonly<Record<string, string>>;
    /**
     * Parsed embedRemotes (typed for users as EmbedRemotesConfig in
     * zephyr-native-internal); present only when enabled.
     */
    embedRemotes?: ResolvedEmbedRemotes;
    nativeRuntime?: NativeRuntimeConfig;
  }
>;

/** Parsed `embedRemotes`. */
type ResolvedEmbedRemotes = Readonly<{
  exclude: readonly string[];
  /** Levels of remotes to embed: 1 is the host's own remotes, 2 adds theirs, and so on. */
  depth: number;
}>;

const CONFIG_FILE_NAMES = [
  'zephyr.config.ts',
  'zephyr.config.mts',
  'zephyr.config.cts',
  'zephyr.config.js',
  'zephyr.config.mjs',
  'zephyr.config.cjs',
] as const;

const CONFIG_FIELDS = new Set<string>([
  'org',
  'project',
  'appName',
  'remoteDependencies',
  'dependencyUrlMode',
  'runtimeManifest',
  'embedRemotes',
  'nativeRuntime',
  'buildEnv',
]);

const CONFIG_ERROR_MAX_LENGTH = 1_000;

interface CachedConfig {
  fingerprint: string;
  config: ResolvedZephyrConfig;
}

const configCache = new Map<string, CachedConfig>();

/** Provides contextual typing without changing the supplied configuration. */
export function defineConfig(config: ZephyrConfig): ZephyrConfig {
  return config;
}

/** Normalize a bundler context to the directory all project-local reads must use. */
export function resolveZephyrContextDirectory(context?: string): string {
  const startingPath = context?.trim() || process.cwd();
  const absolutePath = isAbsolute(startingPath)
    ? startingPath
    : resolve(process.cwd(), startingPath);

  try {
    return statSync(absolutePath).isFile() ? dirname(absolutePath) : absolutePath;
  } catch {
    // Bundlers can provide a path before all output directories exist. Treat it as a
    // directory; callers which require it to exist will return their domain error.
    return absolutePath;
  }
}

/** Load and validate the nearest Zephyr config without reading environment overrides. */
export function getZephyrConfig(context?: string): ResolvedZephyrConfig {
  const configPath = findConfigPath(resolveZephyrContextDirectory(context));
  if (!configPath) {
    return Object.freeze({});
  }

  const canonicalPath = getCanonicalConfigPath(configPath);
  const fingerprint = getConfigFingerprint(canonicalPath);
  const cached = configCache.get(canonicalPath);
  if (cached?.fingerprint === fingerprint) {
    return cached.config;
  }

  const config = loadConfigModule(canonicalPath);
  configCache.set(canonicalPath, { fingerprint, config });
  return config;
}

/** Merge config dependencies over package dependencies without mutating either input. */
export function mergeRemoteDependencies(
  packageDependencies: Record<string, string> | undefined,
  config: ResolvedZephyrConfig
): Record<string, string> | undefined {
  if (!packageDependencies && !config.remoteDependencies) {
    return undefined;
  }

  return {
    ...packageDependencies,
    ...config.remoteDependencies,
  };
}

/**
 * Tells whether a Zephyr config file applies to `context`, without loading it. Loading
 * runs the file, which read-only tools must not do.
 */
export function hasZephyrConfigFile(context?: string): boolean {
  try {
    return findConfigPath(resolveZephyrContextDirectory(context)) !== undefined;
  } catch {
    // Several config files at once is an error that loading would report.
    return true;
  }
}

function findConfigPath(startingDirectory: string): string | undefined {
  let directory = startingDirectory;

  while (true) {
    const matches = CONFIG_FILE_NAMES.map((fileName) => join(directory, fileName)).filter(
      isFile
    );

    if (matches.length > 1) {
      throwConfigError(
        directory,
        `multiple config files found: ${matches.map((file) => basename(file)).join(', ')}`
      );
    }
    if (matches[0]) {
      return matches[0];
    }

    const parent = dirname(directory);
    if (parent === directory) {
      return undefined;
    }
    directory = parent;
  }
}

function isFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function getCanonicalConfigPath(configPath: string): string {
  try {
    return realpathSync(configPath);
  } catch (error: unknown) {
    throwConfigError(
      configPath,
      `failed to resolve config path: ${safeConfigErrorMessage(error)}`
    );
  }
}

function getConfigFingerprint(configPath: string): string {
  try {
    const stats = statSync(configPath);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch (error: unknown) {
    throwConfigError(
      configPath,
      `failed to inspect config: ${safeConfigErrorMessage(error)}`
    );
  }
}

function loadConfigModule(configPath: string): ResolvedZephyrConfig {
  try {
    // Jiti's moduleCache:false does not evict a native .cjs require performed by a prior
    // Jiti instance. The stat fingerprint has already changed, so evict only this exact
    // config entry before re-executing it; unchanged reads return from configCache above.
    const requireFromConfig = createRequire(configPath);
    delete requireFromConfig.cache[configPath];
    const jiti = createJiti(configPath, {
      interopDefault: true,
      moduleCache: false,
    });
    const loaded = jiti(configPath) as { default?: unknown } | unknown;
    const config =
      isObject(loaded) && 'default' in loaded ? loaded['default'] : (loaded as unknown);
    return parseConfig(config, configPath);
  } catch (error: unknown) {
    if (ZephyrError.is(error, ZeErrors.ERR_ZEPHYR_CONFIG_NOT_VALID)) {
      throw error;
    }

    throwConfigError(
      configPath,
      `failed to load config: ${safeConfigErrorMessage(error)}`
    );
  }
}

function parseConfig(value: unknown, configPath: string): ResolvedZephyrConfig {
  if (!isObject(value)) {
    throwConfigError(configPath, 'default export must be an object');
  }

  const unknownFields = Object.keys(value).filter((field) => !CONFIG_FIELDS.has(field));
  if (unknownFields.length > 0) {
    throwConfigError(
      configPath,
      `unknown field${unknownFields.length === 1 ? '' : 's'}: ${unknownFields.join(', ')}`
    );
  }

  const org = readOptionalString(value['org'], 'org', configPath);
  const project = readOptionalString(value['project'], 'project', configPath);
  const appName = readOptionalString(value['appName'], 'appName', configPath);
  const remoteDependencies = readRemoteDependencies(
    value['remoteDependencies'],
    configPath
  );
  const dependencyUrlMode = readDependencyUrlMode(value['dependencyUrlMode'], configPath);
  const runtimeManifest = readOptionalString(
    value['runtimeManifest'],
    'runtimeManifest',
    configPath
  );
  const embedRemotes = readEmbedRemotes(value['embedRemotes'], configPath);
  const nativeRuntime = readNativeRuntime(value['nativeRuntime'], configPath);
  if (nativeRuntime && runtimeManifest) {
    throwConfigError(configPath, 'nativeRuntime cannot use runtimeManifest overrides');
  }
  if (
    nativeRuntime?.role === 'shell' &&
    nativeRuntime.selection &&
    (dependencyUrlMode !== 'version' ||
      embedRemotes?.depth !== 1 ||
      embedRemotes.exclude.length)
  ) {
    throwConfigError(
      configPath,
      'nativeRuntime.selection requires dependencyUrlMode "version" and embedRemotes true'
    );
  }
  const buildEnv = readBuildEnv(value['buildEnv'], configPath);

  return Object.freeze({
    ...(org ? { org } : {}),
    ...(project ? { project } : {}),
    ...(appName ? { appName } : {}),
    ...(remoteDependencies ? { remoteDependencies } : {}),
    ...(dependencyUrlMode ? { dependencyUrlMode } : {}),
    ...(runtimeManifest ? { runtimeManifest } : {}),
    ...(embedRemotes ? { embedRemotes } : {}),
    ...(nativeRuntime ? { nativeRuntime } : {}),
    ...(buildEnv ? { buildEnv } : {}),
  });
}

function readNativeRuntime(
  value: unknown,
  configPath: string
): NativeRuntimeConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value) || (value['role'] !== 'shell' && value['role'] !== 'remote')) {
    throwConfigError(configPath, 'nativeRuntime.role must be "shell" or "remote"');
  }
  const role = value['role'];
  const fields = ['role', 'capabilities'];
  if (role === 'shell') fields.push('shellRecord', 'selection');
  if (Object.keys(value).some((key) => !fields.includes(key))) {
    throwConfigError(configPath, 'nativeRuntime has an unknown field for this role');
  }
  const capabilities = value['capabilities'] === undefined ? [] : value['capabilities'];
  if (
    !Array.isArray(capabilities) ||
    !capabilities.every(
      (item) => typeof item === 'string' && item.trim() === item && item !== ''
    ) ||
    new Set(capabilities).size !== capabilities.length
  ) {
    throwConfigError(
      configPath,
      'nativeRuntime.capabilities must be unique, non-empty strings'
    );
  }
  const base = { capabilities: Object.freeze([...capabilities].sort()) };
  if (role === 'remote') return Object.freeze({ ...base, role });
  const shellRecord = readOptionalString(
    value['shellRecord'],
    'nativeRuntime.shellRecord',
    configPath
  );
  if (!shellRecord || !shellRecord.includes(ZE_TARGET_PLACEHOLDER)) {
    throwConfigError(
      configPath,
      'nativeRuntime.shellRecord must contain the ${target} placeholder'
    );
  }
  const selection = value['selection'];
  if (
    !isObject(selection) ||
    Object.keys(selection).some(
      (key) => !['origin', 'environmentId', 'remotes'].includes(key)
    ) ||
    !isObject(selection['remotes']) ||
    !Object.keys(selection['remotes']).length
  ) {
    throwConfigError(
      configPath,
      'nativeRuntime.selection requires origin, environmentId and named remotes'
    );
  }
  const origin = readOptionalString(
    selection['origin'],
    'nativeRuntime.selection.origin',
    configPath
  );
  const environmentId = readOptionalString(
    selection['environmentId'],
    'nativeRuntime.selection.environmentId',
    configPath
  );
  if (
    !environmentId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      environmentId
    ) ||
    !origin ||
    !origin.startsWith('https://') ||
    !URL.canParse(origin) ||
    new URL(origin).origin !== origin
  ) {
    throwConfigError(
      configPath,
      'nativeRuntime.selection requires an HTTPS origin without path and a lowercase environment UUID'
    );
  }
  const remotes: Record<string, NativeRemotePin> = Object.create(null);
  const uids = new Set<string>();
  for (const [name, pin] of Object.entries(selection['remotes'])) {
    const label = 'nativeRuntime.selection.remotes.' + name;
    if (
      !/^[a-zA-Z0-9_-]+$/.test(name) ||
      Object.hasOwn(Object.prototype, name) ||
      !isObject(pin) ||
      Object.keys(pin).some(
        (key) =>
          ![
            'applicationUid',
            'manifestUrl',
            'manifestDigest',
            'requirementsDigest',
          ].includes(key)
      )
    ) {
      throwConfigError(configPath, 'Invalid nativeRuntime remote pin: ' + name);
    }
    const applicationUid = readOptionalString(
      pin['applicationUid'],
      label + '.applicationUid',
      configPath
    );
    const manifestUrl = readOptionalString(
      pin['manifestUrl'],
      label + '.manifestUrl',
      configPath
    );
    const manifestDigest = readOptionalString(
      pin['manifestDigest'],
      label + '.manifestDigest',
      configPath
    );
    const requirementsDigest = readOptionalString(
      pin['requirementsDigest'],
      label + '.requirementsDigest',
      configPath
    );
    if (
      !applicationUid ||
      !/^[a-z0-9-]+\.[a-z0-9-]+\.[a-z0-9-]+$/.test(applicationUid) ||
      uids.has(applicationUid) ||
      !manifestUrl ||
      !/^https:\/\/[a-z0-9.-]+\/mf-manifest\.json$/.test(manifestUrl) ||
      !URL.canParse(manifestUrl) ||
      new URL(manifestUrl).origin === origin ||
      !manifestDigest ||
      !/^[a-f0-9]{64}$/.test(manifestDigest) ||
      !requirementsDigest ||
      !/^[a-f0-9]{64}$/.test(requirementsDigest)
    ) {
      throwConfigError(
        configPath,
        label +
          ' requires a unique applicationUid, HTTPS version manifestUrl and SHA-256 manifestDigest and requirementsDigest'
      );
    }
    uids.add(applicationUid);
    remotes[name] = Object.freeze({
      applicationUid,
      manifestUrl,
      manifestDigest,
      requirementsDigest,
    });
  }
  return Object.freeze({
    ...base,
    role,
    shellRecord,
    selection: Object.freeze({ origin, environmentId, remotes: Object.freeze(remotes) }),
  });
}

const EMBED_REMOTES_FIELDS = new Set(['exclude', 'depth']);

function readEmbedRemotes(
  value: unknown,
  configPath: string
): ResolvedEmbedRemotes | undefined {
  if (value === undefined || value === false) {
    return undefined;
  }
  if (value === true) {
    return Object.freeze({ exclude: Object.freeze([]), depth: 1 });
  }
  if (!isObject(value)) {
    throwConfigError(
      configPath,
      'embedRemotes must be true, false, or { exclude?: string[], depth?: number }'
    );
  }

  const unknownFields = Object.keys(value).filter(
    (field) => !EMBED_REMOTES_FIELDS.has(field)
  );
  if (unknownFields.length > 0) {
    throwConfigError(
      configPath,
      `embedRemotes has unknown field${unknownFields.length === 1 ? '' : 's'}: ${unknownFields.join(', ')}`
    );
  }

  const depth = value['depth'] === undefined ? 1 : value['depth'];
  if (!Number.isInteger(depth) || (depth as number) < 1) {
    throwConfigError(configPath, 'embedRemotes.depth must be a positive integer');
  }

  const exclude = value['exclude'] === undefined ? [] : value['exclude'];
  if (
    !Array.isArray(exclude) ||
    !exclude.every((name) => typeof name === 'string' && name.trim() !== '')
  ) {
    throwConfigError(
      configPath,
      'embedRemotes.exclude must be an array of non-empty strings'
    );
  }
  const names = [...new Set((exclude as string[]).map((name) => name.trim()))];
  return Object.freeze({ exclude: Object.freeze(names), depth: depth as number });
}

function readDependencyUrlMode(
  value: unknown,
  configPath: string
): ZephyrDependencyUrlMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value !== 'selector' && value !== 'version') {
    throwConfigError(
      configPath,
      'dependencyUrlMode must be either "selector" or "version"'
    );
  }
  return value;
}

/**
 * A Build Env with a placeholder other than `${target}` would never match a tag
 * condition.
 */
function readBuildEnv(value: unknown, configPath: string): string | undefined {
  const buildEnv = readOptionalString(value, 'buildEnv', configPath);
  const unsupported = buildEnv
    ?.replaceAll(ZE_TARGET_PLACEHOLDER, '')
    .match(/\$\{[^}]*\}?/)?.[0];
  if (unsupported) {
    throwConfigError(
      configPath,
      `buildEnv supports only the ${ZE_TARGET_PLACEHOLDER} placeholder, found ${unsupported}`
    );
  }
  return buildEnv;
}

function readOptionalString(
  value: unknown,
  field: string,
  configPath: string
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throwConfigError(configPath, `${field} must be a string`);
  }

  const normalized = value.trim();
  if (!normalized) {
    throwConfigError(configPath, `${field} must not be empty`);
  }
  return normalized;
}

function readRemoteDependencies(
  value: unknown,
  configPath: string
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isObject(value)) {
    throwConfigError(
      configPath,
      'remoteDependencies must be an object with string values'
    );
  }

  const dependencies: Record<string, string> = {};
  for (const [name, reference] of Object.entries(value)) {
    if (!name.trim()) {
      throwConfigError(configPath, 'remoteDependencies keys must not be empty');
    }
    if (typeof reference !== 'string') {
      throwConfigError(configPath, `remoteDependencies.${name} must be a string`);
    }
    if (!reference.trim()) {
      throwConfigError(configPath, `remoteDependencies.${name} must not be empty`);
    }
    dependencies[name] = reference.trim();
  }
  return Object.freeze(dependencies);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeConfigErrorMessage(error: unknown): string {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const redacted = redactString(rawMessage);
  if (redacted.length <= CONFIG_ERROR_MAX_LENGTH) {
    return redacted;
  }
  return `${redacted.slice(0, CONFIG_ERROR_MAX_LENGTH)}…[truncated]`;
}

function throwConfigError(configPath: string, message: string): never {
  throw new ZephyrError(ZeErrors.ERR_ZEPHYR_CONFIG_NOT_VALID, {
    message: `at ${configPath}: ${safeConfigErrorMessage(message)}`,
  });
}
