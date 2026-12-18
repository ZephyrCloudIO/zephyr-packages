import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import type {
  NativeRuntimeRequirements,
  NativeRuntimeTarget,
} from 'zephyr-edge-contract';
import { assertNativeBuildTarget, type NativeBuildTarget } from './native-target';

type Inventory = Record<string, string>;

interface NativeInputs {
  modules: Inventory;
  shared: Inventory;
  capabilities: readonly string[];
}

export interface NativeShellRecord extends NativeRuntimeTarget, NativeInputs {
  expoDigest: string;
}

interface BuildOptions {
  projectRoot: string;
  platform: NativeBuildTarget;
  shared: Record<string, unknown>;
  capabilities?: readonly string[];
}

interface FingerprintSource {
  id?: string;
  filePath?: string;
  hash?: string;
  reasons: string[];
}

interface ExpoFingerprint {
  createFingerprintAsync(
    root: string,
    options: { platforms: NativeBuildTarget[]; hashAlgorithm: 'sha256' }
  ): Promise<{ hash: string; sources: FingerprintSource[] }>;
}

const SHA256 = /^[a-f0-9]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sorted(values: Inventory): Inventory {
  return Object.fromEntries(
    Object.keys(values)
      .sort()
      .map((key) => [key, values[key]])
  );
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function canonicalInputs(inputs: NativeInputs): NativeRuntimeRequirements {
  return {
    modules: sorted(inputs.modules),
    shared: sorted(inputs.shared),
    capabilities: [...inputs.capabilities].sort(),
  };
}

// Fixed field order, sorted set-like inputs. Never include paths, timestamps or raw Expo config.
export function shellRecord(
  shell: Omit<NativeShellRecord, 'runtimeId'>
): NativeShellRecord {
  const payload = {
    schemaVersion: 1 as const,
    platform: shell.platform,
    shellApplicationUid: shell.shellApplicationUid,
    expoDigest: shell.expoDigest,
    ...canonicalInputs(shell),
  };
  return { ...payload, runtimeId: 'v1-' + digest(payload) };
}

function sharedVersions(
  shared: BuildOptions['shared'],
  role: 'shell' | 'remote'
): Inventory {
  const versions: Inventory = Object.create(null);
  for (const [name, settings] of Object.entries(shared)) {
    if (
      !isRecord(settings) ||
      settings['singleton'] !== true ||
      (role === 'shell'
        ? settings['eager'] !== true || settings['import'] === false
        : settings['import'] !== false || settings['eager'] === true)
    ) {
      throw new Error(
        `nativeRuntime: ${name} must be a singleton ${role === 'shell' ? 'provided eagerly by the shell' : 'consumed with import: false'}`
      );
    }
    const version = role === 'shell' ? settings['version'] : settings['requiredVersion'];
    if (
      typeof version !== 'string' ||
      !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version) ||
      (settings['version'] !== undefined && settings['version'] !== version)
    ) {
      throw new Error(
        `nativeRuntime: declare the exact ${name} version in the ${role} share`
      );
    }
    versions[name] = version;
  }
  if (!versions['react'] || !versions['react-native'])
    throw new Error('nativeRuntime requires React and React Native singleton shares');
  // Metro supplies this extra shared specifier while normalizing options. Include
  // it when CI prepares the contract directly from the unnormalized config too.
  versions['react-native/Libraries/Network/RCTNetworking'] ??= versions['react-native'];
  return versions;
}

/**
 * Read Expo from the app, so the generated native project and fingerprint use the same
 * SDK.
 */
async function inventory(options: BuildOptions, role: 'shell' | 'remote') {
  const { platform, shared, capabilities = [] } = options;
  assertNativeBuildTarget(platform, 'nativeRuntime.platform', 'metro');
  const root = resolve(options.projectRoot);
  const load = createRequire(resolve(root, 'package.json'));
  const expo: ExpoFingerprint = load('expo/fingerprint');
  const { hash, sources } = await expo.createFingerprintAsync(root, {
    platforms: [platform],
    hashAlgorithm: 'sha256',
  });
  if (!SHA256.test(hash))
    throw new Error('nativeRuntime requires a SHA-256 Expo fingerprint');
  for (const id of [
    'expoConfig',
    'expoAutolinkingConfig:' + platform,
    'rncoreAutolinkingConfig:' + platform,
  ]) {
    if (!sources.some((s) => s.id === id && s.hash && SHA256.test(s.hash)))
      throw new Error('Incomplete native fingerprint: missing ' + id);
  }
  const roots = new Set<string>();
  const modules: Inventory = Object.create(null);
  for (const source of sources) {
    if (
      source.id ||
      !source.reasons.some(
        (reason) => reason.includes('Autolinking') || reason === 'package:react-native'
      )
    )
      continue;
    if (
      !source.filePath ||
      !source.hash ||
      !SHA256.test(source.hash) ||
      !source.filePath.endsWith('package.json')
    ) {
      throw new Error(
        'Unsupported native dependency source. Use the Expo package fingerprint policy.'
      );
    }
    roots.add(dirname(realpathSync(resolve(root, source.filePath))));
    const { name, version } = JSON.parse(
      readFileSync(resolve(root, source.filePath), 'utf8')
    );
    if (typeof name !== 'string' || !name || typeof version !== 'string' || !version)
      throw new Error('Missing native package name or version');
    const identity = version + '#' + source.hash;
    if (modules[name] && modules[name] !== identity)
      throw new Error('Multiple native versions of ' + name);
    modules[name] = identity;
  }
  const versions = sharedVersions(shared, role);
  if (!modules['react-native'] || !modules['expo'])
    throw new Error('Missing React Native or Expo autolinking data');
  for (const [key, version] of Object.entries(versions)) {
    const pkg = key
      .split('/')
      .slice(0, key.startsWith('@') ? 2 : 1)
      .join('/');
    if (modules[pkg] && !modules[pkg].startsWith(version + '#'))
      throw new Error(
        `Native share ${key}@${version} disagrees with installed ${modules[pkg]}`
      );
  }
  if (load('react/package.json').version !== versions['react'])
    throw new Error('React share disagrees with installed React');
  if (
    new Set(capabilities).size !== capabilities.length ||
    !capabilities.every(
      (name) => typeof name === 'string' && name.trim() && name === name.trim()
    )
  )
    throw new Error('Invalid native capabilities');
  return { expoDigest: hash, modules, shared: versions, capabilities, roots };
}

/**
 * Generate before packaging a shell. Register this record and retain it alongside the
 * binary.
 */
export async function createNativeShellRecord(
  options: BuildOptions & { shellApplicationUid: string }
): Promise<NativeShellRecord> {
  const { platform, shellApplicationUid } = options;
  if (!/^[a-z0-9-]+\.[a-z0-9-]+\.[a-z0-9-]+$/.test(shellApplicationUid))
    throw new Error('Expected a Zephyr shell application UID');
  return shellRecord({
    schemaVersion: 1,
    platform,
    shellApplicationUid,
    ...(await inventory(options, 'shell')),
  });
}

export function readNativeShellRecord(
  file: string,
  platform: NativeBuildTarget
): NativeShellRecord {
  const shell: NativeShellRecord = JSON.parse(readFileSync(file, 'utf8'));
  if (
    !shell ||
    shell.schemaVersion !== 1 ||
    shell.platform !== platform ||
    !SHA256.test(shell.expoDigest) ||
    typeof shell.shellApplicationUid !== 'string' ||
    !shell.shellApplicationUid ||
    !isRecord(shell.modules) ||
    !isRecord(shell.shared) ||
    !Array.isArray(shell.capabilities) ||
    shellRecord(shell).runtimeId !== shell.runtimeId
  )
    throw new Error(`Invalid ${platform} native shell record: ${file}`);
  return shell;
}

// Candidate native packages for Metro graph resolution. Do not publish this entire inventory.
export async function collectNativeInventory(options: BuildOptions) {
  const { modules, shared, capabilities, roots } = await inventory(options, 'remote');
  return {
    modules,
    shared,
    capabilities,
    roots,
    projectRoot: realpathSync(options.projectRoot),
  };
}

export function nativeRequirements(inputs: NativeInputs) {
  const requirements = canonicalInputs(inputs);
  return { requirements, requirementsDigest: digest(requirements) };
}

/** Verify the exact staged subset against the shell before writing its offline copy. */
export function assertNativeRequirements(
  shell: NativeShellRecord,
  name: string,
  value: unknown,
  requirementsDigest: string
): void {
  if (
    !isRecord(value) ||
    !isRecord(value['modules']) ||
    !isRecord(value['shared']) ||
    !Array.isArray(value['capabilities']) ||
    !value['capabilities'].every((capability) => typeof capability === 'string') ||
    !value['modules']['expo'] ||
    !value['modules']['react-native'] ||
    !value['shared']['react'] ||
    !value['shared']['react-native'] ||
    !Object.values(value['modules']).every((v) => typeof v === 'string') ||
    !Object.values(value['shared']).every((v) => typeof v === 'string')
  ) {
    throw new Error('Malformed native requirements for ' + name);
  }
  const { requirements, requirementsDigest: actual } = nativeRequirements({
    modules: value['modules'] as Inventory,
    shared: value['shared'] as Inventory,
    capabilities: value['capabilities'],
  });
  if (actual !== requirementsDigest)
    throw new Error('Mismatched native requirements digest for ' + name);
  for (const group of ['modules', 'shared'] as const) {
    for (const [key, required] of Object.entries(requirements[group])) {
      if (!Object.hasOwn(shell[group], key) || shell[group][key] !== required) {
        throw new Error(
          `${name} requires ${key}@${required.split('#')[0]} on ${shell.platform}. Shell ${shell.runtimeId} has no matching ${group} entry.`
        );
      }
    }
  }
  for (const capability of requirements.capabilities) {
    if (!shell.capabilities.includes(capability))
      throw new Error(name + ' requires native capability ' + capability);
  }
}
