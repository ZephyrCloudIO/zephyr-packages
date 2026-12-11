// BDD description (unit tests are generated from this description):
//
// Feature: Public build-target contract
//
//   Scenario: the shared contract lists every publishable target
//     Given the ZEPHYR_BUILD_TARGETS list
//     Then it contains web, ios, android and worker
//     And isZephyrBuildTarget accepts each of them
//
//   Scenario: unsupported values are rejected by both guards
//     Given desktop, tap-app, undefined, an empty string, "WORKER" or 42
//     Then isZephyrBuildTarget returns false
//     And assertZephyrBuildTarget and assertZephyrBundlerBuildTarget throw
//     And the bundler guard does not advertise worker
//
//   Scenario: bundler plugins accept web, ios and android
//     Given web, ios or android
//     Then assertZephyrBundlerBuildTarget does not throw
//
//   Scenario: bundler plugins reject worker
//     Given the worker target
//     Then assertZephyrBundlerBuildTarget throws a TypeError
//     And the message names the option, ze-cli, "--target worker" and "may come later"
import { describe, expect, it } from '@rstest/core';
import {
  assertZephyrBuildTarget,
  assertZephyrBundlerBuildTarget,
  isZephyrBuildTarget,
  ZEPHYR_BUILD_TARGETS,
  ZEPHYR_BUNDLER_BUILD_TARGETS,
} from './build-target';

function messageOf(fn: () => void): string {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return '';
}

describe('ZephyrBuildTarget', () => {
  it('lists every publishable target including worker', () => {
    expect(ZEPHYR_BUILD_TARGETS).toEqual(['web', 'ios', 'android', 'worker']);
    for (const target of ZEPHYR_BUILD_TARGETS) {
      expect(isZephyrBuildTarget(target)).toBe(true);
    }
  });

  it('keeps the bundler list equal to web, ios and android in order', () => {
    expect(ZEPHYR_BUNDLER_BUILD_TARGETS).toEqual(['web', 'ios', 'android']);
  });

  it('rejects unsupported target values', () => {
    for (const value of ['desktop', 'tap-app', undefined, '', 'WORKER', 42, null]) {
      expect(isZephyrBuildTarget(value)).toBe(false);
    }
  });

  it('fails fast when an untyped public option supplies an unsupported target', () => {
    expect(() => assertZephyrBuildTarget('desktop', 'withZephyr({ target })')).toThrow(
      'withZephyr({ target }) must be one of web, ios, android, worker; received "desktop".'
    );
  });

  it('rejects the retired tap-app target', () => {
    expect(() => assertZephyrBuildTarget('tap-app', 'withZephyr({ target })')).toThrow(
      'withZephyr({ target }) must be one of web, ios, android, worker; received "tap-app".'
    );
  });
});

describe('assertZephyrBundlerBuildTarget', () => {
  it('accepts web, ios and android', () => {
    for (const target of ['web', 'ios', 'android']) {
      expect(() => assertZephyrBundlerBuildTarget(target)).not.toThrow();
    }
  });

  it('rejects unsupported values without advertising worker', () => {
    for (const value of ['desktop', 'tap-app', undefined, '', 'WORKER', 42]) {
      const run = () => assertZephyrBundlerBuildTarget(value, 'withZephyr({ target })');
      expect(run).toThrow(TypeError);
      const message = messageOf(run);
      expect(message).toContain('must be one of web, ios, android; received');
      expect(message).not.toContain('worker');
    }
  });

  it('rejects worker with a message that points to ze-cli', () => {
    const run = () => assertZephyrBundlerBuildTarget('worker', 'withZephyr({ target })');
    expect(run).toThrow(TypeError);
    const message = messageOf(run);
    expect(message).toBe(
      'withZephyr({ target }) does not support "worker" in bundler plugins. Publish worker builds with ze-cli (ze-cli deploy <directory> --target worker). Worker support in bundler plugins may come later.'
    );
    expect(message).toContain('withZephyr({ target })');
    expect(message).toContain('ze-cli');
    expect(message).toContain('--target worker');
    expect(message).toContain('may come later');
  });

  it('defaults the option name to target', () => {
    expect(() => assertZephyrBundlerBuildTarget('worker')).toThrow(
      /^target does not support/
    );
  });
});
