import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import type { NativeRuntimeBinding, NativeRuntimeTarget } from 'zephyr-edge-contract';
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

function canonicalInputs(inputs: NativeInputs): NativeInputs {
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
  return { expoDigest: hash, modules, shared: versions, capabilities };
}

/**
 * Generate once before building either side. CI retains this private record alongside the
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

export async function collectNativeRequirements(
  options: BuildOptions
): Promise<NativeInputs> {
  return canonicalInputs(await inventory(options, 'remote'));
}

export function bindNativeRequirements(
  shell: NativeShellRecord,
  requirements: NativeInputs,
  importers: ReadonlyMap<string, string>
): NativeRuntimeBinding {
  for (const group of ['modules', 'shared'] as const) {
    for (const [name, required] of Object.entries(requirements[group])) {
      const provided = Object.hasOwn(shell[group], name) ? shell[group][name] : undefined;
      if (provided !== required) {
        const importer = importers.get(name) ?? 'Remote';
        throw new Error(
          `${importer} requires ${name}@${required.split('#')[0]} on ${shell.platform}. Shell ${shell.runtimeId} provides ${provided ?? 'no matching ' + group + ' entry'}. Link it in the shell or target a compatible build.`
        );
      }
    }
  }
  for (const capability of requirements.capabilities) {
    if (!shell.capabilities.includes(capability))
      throw new Error('Shell lacks native capability ' + capability);
  }
  const { schemaVersion, platform, runtimeId, shellApplicationUid } = shell;
  return {
    schemaVersion,
    platform,
    runtimeId,
    shellApplicationUid,
    requirementsDigest: digest(canonicalInputs(requirements)),
  };
}
