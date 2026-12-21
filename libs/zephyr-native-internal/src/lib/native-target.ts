import { assertZephyrBundlerBuildTarget } from 'zephyr-edge-contract';

export const NATIVE_BUILD_TARGETS = ['ios', 'android'] as const;

export type NativeBuildTarget = (typeof NATIVE_BUILD_TARGETS)[number];

function formatTarget(target: unknown): string {
  if (target === undefined) {
    return 'undefined';
  }

  try {
    return JSON.stringify(target) ?? String(target);
  } catch {
    return `<${typeof target}>`;
  }
}

/**
 * Metro and Re.Pack produce React Native platform bundles only, so every other target is
 * rejected, even when plain-JS callers bypass TypeScript.
 */
export function assertNativeBuildTarget(
  target: unknown,
  source: string
): asserts target is NativeBuildTarget {
  if (target === 'ios' || target === 'android') {
    return;
  }

  if (target === 'worker') {
    // Always throws the shared worker message that points to ze-cli.
    assertZephyrBundlerBuildTarget(target, source);
  }

  throw new TypeError(
    `${source} must be "ios" or "android"; received ${formatTarget(target)}.`
  );
}
