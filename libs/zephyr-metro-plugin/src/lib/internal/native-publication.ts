import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ConfigT } from 'metro-config';
import type { NativeRuntimeBinding, NativeRuntimeEvidence } from 'zephyr-edge-contract';
import {
  nativeRequirements,
  type collectNativeInventory,
  executableFiles,
  type NativeBuildTarget,
} from 'zephyr-native-internal';
import type { OutputAsset } from './types';

type ModuleGraph = Parameters<ConfigT['serializer']['experimentalSerializerHook']>[0];
type Inventory = Awaited<ReturnType<typeof collectNativeInventory>>;
type Package = { dir: string; name: string; version: string };

/** One command may serialize multiple containers and exposes. Inspect their union. */
export class NativePublication {
  private readonly packages = new Map<string, Package | undefined>();
  private readonly checked = new Set<string>();
  private readonly used = new Set(['expo', 'react-native']);
  private observedGraph = false;

  constructor(
    private readonly platform: NativeBuildTarget,
    private readonly inventory: Inventory
  ) {
    // MF replaces consumed imports with generated delegates. Include the declared
    // singleton contract even when Metro no longer emits these package paths.
    for (const key of Object.keys(inventory.shared)) {
      this.used.add(
        key
          .split('/')
          .slice(0, key.startsWith('@') ? 2 : 1)
          .join('/')
      );
    }
  }

  // Resolve ownership by the actual package boundary, including workspace sources
  // outside node_modules. Subpath metadata can contain a nameless package.json.
  private owner(dir: string): Package | undefined {
    if (this.packages.has(dir)) return this.packages.get(dir);
    const packageJson = join(dir, 'package.json');
    if (existsSync(packageJson)) {
      const { name, version } = JSON.parse(readFileSync(packageJson, 'utf8'));
      if (typeof name === 'string' && name) {
        const pkg = { dir, name, version };
        this.packages.set(dir, pkg);
        return pkg;
      }
    }
    const parent = dirname(dir);
    const pkg = parent === dir ? undefined : this.owner(parent);
    this.packages.set(dir, pkg);
    return pkg;
  }

  observe(graph: ModuleGraph): void {
    if (graph.transformOptions.platform !== this.platform)
      throw new Error('Wrong Metro graph platform for native runtime');
    for (const { dependencies, path } of graph.dependencies.values()) {
      for (const dep of dependencies.values()) {
        if (!('absolutePath' in dep)) continue;
        const specifier = dep.data.name;
        const pkg = this.owner(dirname(dep.absolutePath));
        if (!pkg) continue;
        const { name, dir, version } = pkg;
        if (
          name === 'react-native' ||
          name === 'expo-modules-core' ||
          (name === 'react' && specifier === 'react')
        ) {
          throw new Error(
            `${path} bundled ${specifier} in the remote. Share the exact specifier from the native shell.`
          );
        }
        if (this.checked.has(dir)) continue;
        this.checked.add(dir);
        // The app itself may contain a generated Android project after Expo prebuild.
        if (realpathSync(dir) === this.inventory.projectRoot) continue;
        if (Object.hasOwn(this.inventory.modules, name)) {
          if (
            !this.inventory.roots.has(realpathSync(dir)) ||
            !this.inventory.modules[name].startsWith(version + '#')
          ) {
            throw new Error(
              `${path} resolves a different ${name}@${version} from Expo autolinking`
            );
          }
          this.used.add(name);
        } else if (
          existsSync(join(dir, 'expo-module.config.json')) ||
          (this.platform === 'android'
            ? existsSync(join(dir, 'android', 'build.gradle')) ||
              existsSync(join(dir, 'android', 'build.gradle.kts'))
            : readdirSync(dir).some((file) => file.endsWith('.podspec')))
        ) {
          throw new Error(
            `${path} imports ${name}, which is missing from Expo autolinking`
          );
        }
      }
    }
    this.observedGraph ||= graph.dependencies.size > 0;
  }

  /** Bind before the uploader indexes the final asset bytes. */
  seal(
    assets: Record<string, OutputAsset>,
    containerName: string
  ): NativeRuntimeEvidence {
    if (!this.observedGraph)
      throw new Error(
        'No Metro dependency graph. Wrap the Metro config in withZephyr before withModuleFederation.'
      );
    const { modules, shared, capabilities } = this.inventory;
    const { requirements, requirementsDigest } = nativeRequirements({
      modules: Object.fromEntries(
        Object.entries(modules).filter(([name]) => this.used.has(name))
      ),
      shared,
      capabilities,
    });
    const binding: NativeRuntimeBinding = {
      schemaVersion: 1,
      platform: this.platform,
      requirementsDigest,
    };
    const asset = assets['mf-manifest.json'];
    if (!asset) throw new Error('nativeRuntime requires mf-manifest.json');
    const manifest = JSON.parse(Buffer.from(asset.source).toString('utf8'));
    manifest.nativeRuntime = binding;
    manifest.nativeRequirements = requirements;
    for (const [file, hash] of executableFiles(manifest, binding, containerName)) {
      if (
        !assets[file] ||
        createHash('sha256').update(assets[file].source).digest('hex') !== hash
      )
        throw new Error('Missing or invalid native asset: ' + file);
    }
    asset.source = JSON.stringify(manifest);
    return {
      ...binding,
      requirements,
      manifestDigest: createHash('sha256').update(asset.source).digest('hex'),
    };
  }
}
