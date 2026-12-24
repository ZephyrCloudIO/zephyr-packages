import type {
  ZephyrBuildHooks,
  ZephyrBundlerBuildTarget,
  ZephyrEngine,
} from 'zephyr-agent';
import type { XPackBuildCoordinator } from 'zephyr-xpack-internal';

export interface ZephyrRspackPluginOptions {
  /** Zephyr build target: `web`, `ios` or `android`. */
  target?: ZephyrBundlerBuildTarget;
  /** Wait for HTML processing before deployment when the framework emits HTML late. */
  wait_for_index_html?: boolean;
  hooks?: ZephyrBuildHooks;
  /**
   * Rethrow Zephyr errors routed through `handleGlobalError`, including single-compiler
   * configuration and upload failures. `false` does not suppress compilation errors or
   * coordinated-build failures. Takes precedence over `ZE_FAIL_BUILD`. When neither is
   * set, defaults to true in CI with a nonempty `ZE_CI_TOKEN` and false otherwise. A
   * deploy that a permission profile denied (`ZE10038`) fails any CI run, whatever
   * credential it uses, unless this option or `ZE_FAIL_BUILD` says otherwise.
   */
  failBuild?: boolean;
  /** Override automatic CSR/SSR detection for coordinated compiler arrays. */
  snapshotType?: 'csr' | 'ssr';
  /** Server entrypoint relative to the shared output root. */
  entrypoint?: string;
  /** Framework integration only: true when the framework runs its own dev server. */
  __devServer?: boolean;
  /** Framework integration only: shared logical-build state for compiler wrappers. */
  __engine?: ZephyrEngine;
  /** Framework integration only. */
  __coordinator?: XPackBuildCoordinator;
  /** Framework integration only. */
  __participant?: string;
  /** Framework integration only. */
  __assetPrefix?: string;
}
