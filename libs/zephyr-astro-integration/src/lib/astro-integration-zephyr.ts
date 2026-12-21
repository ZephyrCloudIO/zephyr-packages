import type { AstroIntegration, HookParameters, ViteUserConfig } from 'astro' with {
  'resolution-mode': 'import',
};
import { fileURLToPath } from 'node:url';
import type {
  ZephyrLegacyModuleFederationConfig,
  ZephyrModuleFederationBuildMetadata,
  ZephyrModuleFederationConfig,
} from 'zephyr-edge-contract';
import {
  assertZephyrBundlerBuildTarget,
  handleGlobalError,
  rewriteEnvReadsToVirtualModule,
  zeBuildDashData,
  ZephyrEngine,
  isZephyrDisabled,
  logZephyrDisabled,
  type ZephyrBuildHooks,
  type ZephyrBundlerBuildTarget,
} from 'zephyr-agent';
import { extractAstroAssetsFromBuildHook } from './internal/extract-astro-assets-map';

/**
 * Vite plugin type from the Vite copy Astro resolves. Importing `Plugin` from `vite`
 * directly breaks when Astro needs a newer Vite than this package: the two copies are
 * compared structurally and TypeScript exceeds its stack depth (TS2321).
 */
type AstroVitePlugin = Extract<
  NonNullable<ViteUserConfig['plugins']>[number],
  { name: string }
>;

type AstroBuildDoneParams = HookParameters<'astro:build:done'> & {
  assets?: Record<string, unknown> | Map<string, unknown> | Array<unknown>;
};

export interface ZephyrAstroOptions {
  /** Zephyr build target for the published snapshot. */
  target?: ZephyrBundlerBuildTarget;
  /** Every JSON-serializable Module Federation container included in the snapshot. */
  mfConfigs?: ZephyrModuleFederationConfig[];
  /** Dashboard metadata paired with each entry in `mfConfigs`. */
  federation?: ZephyrModuleFederationBuildMetadata[];
  hooks?: ZephyrBuildHooks;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

/**
 * Keep the legacy snapshot field only for its unambiguous, complete shape. The complete
 * `mfConfigs` array remains the source of truth for multi-container publications.
 */
function getLegacyModuleFederationConfig(
  mfConfigs: ZephyrAstroOptions['mfConfigs']
): ZephyrLegacyModuleFederationConfig | undefined {
  const config = mfConfigs?.length === 1 ? mfConfigs[0] : undefined;
  if (!config || !nonEmptyString(config.name) || !nonEmptyString(config.filename)) {
    return undefined;
  }

  return config as ZephyrLegacyModuleFederationConfig;
}

export function withZephyr(options?: ZephyrAstroOptions): AstroIntegration {
  if (options?.target !== undefined) {
    assertZephyrBundlerBuildTarget(options.target, 'withZephyr({ target })');
  }

  // Skip mode: Astro builds the site as it is. No engine, token, git information,
  // Vite rewrite or request. A successful build says it was not deployed.
  if (isZephyrDisabled()) {
    return {
      name: 'with-zephyr',
      hooks: {
        'astro:build:done': () => {
          logZephyrDisabled();
        },
      },
    };
  }

  const { zephyr_engine_defer, zephyr_defer_create } = ZephyrEngine.defer_create();
  const hooks = options?.hooks;
  let cachedSpecifier: string | undefined;

  const getEnvSpecifier = async (): Promise<string> => {
    if (!cachedSpecifier) {
      const zephyrEngine = await zephyr_engine_defer;
      cachedSpecifier = `env:vars:${zephyrEngine.application_uid}`;
    }
    return cachedSpecifier;
  };

  const viteZePublicPlugin: AstroVitePlugin = {
    name: 'with-zephyr-astro-env',
    // Run before Vite replaces import.meta.env so ZE_PUBLIC_* reads stay dynamic.
    enforce: 'pre' as const,
    configResolved: async (config) => {
      // Vite 8 is ESM-only. Load its runtime API natively so this integration can
      // continue publishing both CommonJS and ESM entrypoints.
      const vite = await import('vite');
      try {
        const loaded = vite.loadEnv(config.mode || 'production', config.root, '');

        for (const [k, v] of Object.entries(loaded)) {
          if (
            k.startsWith('ZE_PUBLIC_') &&
            typeof v === 'string' &&
            !(k in process.env)
          ) {
            process.env[k] = v;
          }
        }
      } catch (error) {
        handleGlobalError(error);
      }
    },
    resolveId: async (source: string) => {
      try {
        const specifier = await getEnvSpecifier();
        if (source === specifier) {
          if (process.env['NODE_ENV'] === 'development') {
            return '/zephyr-manifest.json';
          }
          return { id: source, external: true };
        }
      } catch {
        // ignore
      }
      return null;
    },
    transform: {
      order: 'post',
      filter: {
        id: /\.(mjs|cjs|js|ts|jsx|tsx)(?:$|\?)/,
      },
      handler: async (code: string, id: string) => {
        try {
          if (id.includes('node_modules')) {
            return null;
          }

          const specifier = await getEnvSpecifier();
          const result = rewriteEnvReadsToVirtualModule(String(code), specifier);
          if (result.code !== code) {
            return {
              code: result.code,
              map: null,
            };
          }
        } catch (error) {
          handleGlobalError(error);
        }

        return null;
      },
    },
    renderChunk: {
      order: 'post',
      handler(code) {
        if (!cachedSpecifier) return null;

        // Vite can omit the JSON attribute when it re-emits an external import.
        const importWithoutAttribute = new RegExp(
          `import\\s+([^\\s]+)\\s+from\\s*['"]${escapeRegExp(cachedSpecifier)}['"](?!\\s+with\\s*\\{)`,
          'g'
        );
        const nextCode = code.replace(
          importWithoutAttribute,
          `import $1 from '${cachedSpecifier}' with { type: 'json' }`
        );
        return nextCode === code ? null : { code: nextCode, map: null };
      },
    },
  };

  return {
    name: 'with-zephyr',
    hooks: {
      'astro:config:setup': ({ updateConfig }: HookParameters<'astro:config:setup'>) => {
        updateConfig({
          vite: {
            plugins: [viteZePublicPlugin],
          },
        });
      },
      'astro:config:done': async ({ config }: HookParameters<'astro:config:done'>) => {
        // config.root is a URL object, convert to file path
        const contextPath = fileURLToPath(config.root);
        // Initialize ZephyrEngine with Astro context
        zephyr_defer_create({
          builder: 'astro',
          context: contextPath,
          ...(options?.target === undefined ? {} : { target: options.target }),
        });
      },
      'astro:build:done': async ({
        dir,
        ...params
      }: HookParameters<'astro:build:done'>) => {
        let zephyr_engine: ZephyrEngine | undefined;
        let buildInProgress = false;
        try {
          zephyr_engine = await zephyr_engine_defer;
          // create() has already allocated generation zero.
          buildInProgress = true;

          // Convert URL to file system path
          const outputPath = fileURLToPath(dir);

          // Set output directory for ZephyrEngine
          zephyr_engine.buildProperties.output = outputPath;

          // Start a new build
          await zephyr_engine.start_new_build();

          // Extract assets from params if available (Astro v5+), fallback to filesystem walking
          const assets = (params as AstroBuildDoneParams).assets;
          const assetsMap = await extractAstroAssetsFromBuildHook(assets, outputPath);

          // Upload assets and build stats
          const buildStats = await zeBuildDashData(zephyr_engine);
          const mfConfig = getLegacyModuleFederationConfig(options?.mfConfigs);
          await zephyr_engine.upload_assets({
            assetsMap,
            buildStats:
              options?.federation === undefined
                ? buildStats
                : { ...buildStats, federation: options.federation },
            ...(mfConfig === undefined ? {} : { mfConfig }),
            ...(options?.mfConfigs === undefined ? {} : { mfConfigs: options.mfConfigs }),
            hooks,
          });

          // Mark build as finished
          buildInProgress = false;
          await zephyr_engine.build_finished();
        } catch (error) {
          if (buildInProgress && zephyr_engine?.hasActiveBuild !== false) {
            buildInProgress = false;
            await zephyr_engine?.build_failed(error);
          }
          handleGlobalError(error);
        } finally {
          if (buildInProgress && zephyr_engine?.hasActiveBuild !== false) {
            zephyr_engine?.build_failed();
          }
        }
      },
    },
  };
}
