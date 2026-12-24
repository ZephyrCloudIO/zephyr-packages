import type {
  ZephyrEngine,
  ZephyrBuildHooks,
  ZephyrBundlerBuildTarget,
} from 'zephyr-agent';
import type {
  ModuleFederationPlugin,
  XStats,
  XStatsCompilation,
} from 'zephyr-xpack-internal';

export interface ZephyrRspressPluginOptions {
  deferEngine: Promise<ZephyrEngine>;
  outDir: string;
  files: string[];
  hooks?: ZephyrBuildHooks;
  /** Deployable browser compilers' Module Federation plugins for publication metadata. */
  mfConfig?: ModuleFederationPlugin[] | ModuleFederationPlugin;
}

/** Internal SSG publication options shared by the Rspress config and build hooks. */
export interface ZephyrRspressSSGOptions {
  hooks?: ZephyrBuildHooks;
  target?: ZephyrBundlerBuildTarget;
  mfConfig?: ModuleFederationPlugin[] | ModuleFederationPlugin;
}

/**
 * Generic type for rspress SSG config that works with both v1 and v2 v1: boolean | {
 * strict?: boolean } v2: boolean | { experimentalWorker?: boolean;
 * experimentalExcludeRoutePaths?: (string | RegExp)[] }
 */
export type SSGConfig = boolean | Record<string, unknown>;

/**
 * Minimal builder config shape for plugin injection Both rspress v1 and v2 support this
 * shape for their builder configuration
 */
export interface BuilderConfigWithPlugins {
  plugins?: unknown[];
}

/**
 * Generic rspress user config that works with both v1 and v2 Uses intersection of both
 * config shapes. The index signature is intentionally omitted to allow compatibility with
 * stricter types like RsbuildConfig that don't have index signatures.
 */
export interface RspressUserConfig {
  plugins?: unknown[];
  ssg?: SSGConfig;
  root?: string;
  outDir?: string;
  // v1 API
  builderPlugins?: unknown[];
  // v2 API - use minimal shape to avoid index signature conflicts
  builderConfig?: BuilderConfigWithPlugins;
}

/** Functions that Rspress passes to the `config` hook of a plugin. */
export interface RspressPluginUtils<TConfig extends RspressUserConfig> {
  addPlugin: (plugin: RspressPlugin<TConfig>) => void;
  removePlugin: (pluginName: string) => void;
}

/**
 * Generic rspress plugin interface that works with both v1 and v2 Uses a generic config
 * type parameter with default
 */
export interface RspressPlugin<TConfig extends RspressUserConfig = RspressUserConfig> {
  name: string;
  config?: (
    config: TConfig,
    utils: RspressPluginUtils<TConfig>,
    isProd: boolean
  ) => TConfig | Promise<TConfig>;
  beforeBuild?: (config?: TConfig, isProd?: boolean) => void | Promise<void>;
  afterBuild?: (config?: TConfig, isProd?: boolean) => void | Promise<void>;
}

/**
 * Plugin that `withZephyr()` returns. The `config` hook is generic and returns the config
 * type that it receives, so the plugin fits the plugin types of rspress v1 and v2.
 */
export interface ZephyrRspressPlugin extends RspressPlugin {
  config: <TConfig extends RspressUserConfig>(
    config: TConfig,
    utils: RspressPluginUtils<TConfig>,
    isProd: boolean
  ) => Promise<TConfig>;
}

export interface StatsAsset {
  name: string;
  size?: number;
  emitted?: boolean;
  chunkNames?: string[];
  info?: {
    minimized?: boolean;
    related?: Record<string, string[]>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export type StatsCompilation = XStatsCompilation & {
  assets?: StatsAsset[];
  errors?: unknown[];
  warnings?: unknown[];
  outputPath?: string;
};

export type Stats = XStats & {
  compilation: XStats['compilation'] & {
    options: {
      context: string;
    };
    assets?: StatsAsset[];
  };
  toJson: (options?: unknown) => StatsCompilation;
};
