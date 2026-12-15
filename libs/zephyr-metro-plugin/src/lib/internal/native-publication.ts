import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { ConfigT } from 'metro-config';
import type { NativeRuntimeEvidence } from 'zephyr-edge-contract';
import {
  bindNativeRequirements,
  type collectNativeRequirements,
  executableFiles,
  type NativeShellRecord,
} from 'zephyr-native-internal';
import type { OutputAsset } from './types';

type ModuleGraph = Parameters<ConfigT['serializer']['experimentalSerializerHook']>[0];

/** One command may serialize multiple containers and exposes. Inspect their union. */
export class NativePublication {
  private readonly importers = new Map<string, string>();
  private readonly checked = new Set<string>();
  private observedGraph = false;

  constructor(
    private readonly root: string,
    private readonly shell: NativeShellRecord,
    private readonly required: Awaited<ReturnType<typeof collectNativeRequirements>>
  ) {}

  observe(graph: ModuleGraph): void {
    if (graph.transformOptions.platform !== this.shell.platform)
      throw new Error('Wrong Metro graph platform for native runtime');
    for (const { dependencies, path } of graph.dependencies.values()) {
      for (const dep of dependencies.values()) {
        if (!('absolutePath' in dep)) continue;
        const specifier = dep.data.name;
        const file = dep.absolutePath.replaceAll('\\', '/');
        if (!this.importers.has(specifier))
          this.importers.set(specifier, relative(this.root, path));
        const pkg = file.match(/^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\//);
        if (!pkg) continue;
        const [, dir, name] = pkg;
        if (!this.importers.has(name))
          this.importers.set(name, relative(this.root, path));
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
        // A transitive JS import can reach an Expo module excluded from autolinking.
        // Never treat such a package as a pure JS dependency.
        if (!Object.hasOwn(this.required.modules, name)) {
          if (existsSync(dir + '/expo-module.config.json')) {
            throw new Error(
              `${path} imports ${name}, which is missing from Expo autolinking`
            );
          }
          continue;
        }
        const { version } = JSON.parse(readFileSync(dir + '/package.json', 'utf8'));
        if (!this.required.modules[name].startsWith(version + '#')) {
          throw new Error(
            `${path} resolves a different ${name}@${version} from Expo autolinking`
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
    const binding = bindNativeRequirements(this.shell, this.required, this.importers);
    const asset = assets['mf-manifest.json'];
    if (!asset) throw new Error('nativeRuntime requires mf-manifest.json');
    const manifest = JSON.parse(Buffer.from(asset.source).toString('utf8'));
    manifest.nativeRuntime = binding;
    for (const [file, hash] of executableFiles(manifest, this.shell, containerName)) {
      if (
        !assets[file] ||
        createHash('sha256').update(assets[file].source).digest('hex') !== hash
      )
        throw new Error('Missing or invalid native asset: ' + file);
    }
    asset.source = JSON.stringify(manifest);
    return {
      ...binding,
      manifestDigest: createHash('sha256').update(asset.source).digest('hex'),
    };
  }
}
