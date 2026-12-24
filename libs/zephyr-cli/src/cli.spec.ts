// BDD description (unit tests are generated from this description):
//
//   Scenario: ze-cli accepts every public build target
//     Given --target worker (also -t worker) with a run command or a deploy directory
//     Then the parsed options carry target "worker"
//
//   Scenario: ze-cli rejects unknown targets
//     Given an unknown or wrongly-cased target such as "WORKER"
//     Then parsing throws "Unsupported Zephyr build target"
//
//   Scenario: the help text lists every target
//     Given --help
//     Then the target line is built from the shared list, including worker
//
//   Scenario: ze-cli no longer accepts the retired tap-app target
//     Given --target tap-app with a run command or a deploy directory
//     Then parsing throws "Unsupported Zephyr build target"
//
//   Scenario: ze-cli rejects the retired --debounce option
//     Given --debounce, with or without a valid value, before a command or after a deploy
//       directory
//     Then parsing throws "--debounce was removed" instead of running its value
//
// The remaining scenarios are described by the test names in this file.
import { describe, expect, it, rs } from '@rstest/core';
import { isJsonDeploy, parseArgs } from './cli';

describe('parseArgs build target', () => {
  it('accepts worker before a run command', () => {
    expect(parseArgs(['--target', 'worker', 'pnpm', 'build'])).toMatchObject({
      command: 'run',
      commandLine: 'pnpm build',
      target: 'worker',
    });
  });

  it('accepts worker after a deploy directory, also through -t', () => {
    expect(parseArgs(['deploy', './dist', '--target', 'worker'])).toMatchObject({
      command: 'deploy',
      directory: './dist',
      target: 'worker',
    });
    expect(parseArgs(['deploy', './dist', '-t', 'worker'])).toMatchObject({
      target: 'worker',
    });
  });

  it('rejects a wrongly-cased or missing worker target', () => {
    expect(() => parseArgs(['deploy', './dist', '--target', 'WORKER'])).toThrow(
      'Unsupported Zephyr build target: WORKER'
    );
    expect(() => parseArgs(['deploy', './dist', '--target'])).toThrow(
      'Unsupported Zephyr build target: undefined'
    );
  });

  it('lists every build target, including worker, in the help text without watch', () => {
    const log = rs.spyOn(console, 'log').mockImplementation(() => undefined);
    const exit = rs.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit');
    }) as never);
    try {
      expect(() => parseArgs(['--help'])).toThrow('exit');
      const help = log.mock.calls.flat().join('\n');
      expect(help).toContain('Build target: web, ios, android, or worker (default: web)');
      expect(help).not.toContain('tap-app');
      expect(help).not.toContain('watch <directory>');
      expect(help).not.toContain('--debounce');
    } finally {
      log.mockRestore();
      exit.mockRestore();
    }
  });

  it('rejects the retired tap-app target before a run command and after a deploy directory', () => {
    expect(() => parseArgs(['--target', 'tap-app', 'pnpm', 'build'])).toThrow(
      'Unsupported Zephyr build target: tap-app'
    );
    expect(() => parseArgs(['deploy', './dist', '--target', 'tap-app'])).toThrow(
      'Unsupported Zephyr build target: tap-app'
    );
  });

  it('rejects the retired subcommand instead of running the system watch binary', () => {
    expect(() =>
      parseArgs([
        'watch',
        './dist',
        '--target',
        'tap-app',
        '--metadata',
        './metadata.json',
      ])
    ).toThrow('ze-cli watch was removed');
    expect(() => parseArgs(['--verbose', 'watch', './dist'])).toThrow('watch mode');
  });

  it('passes watch scripts and bundler flags through to the build command', () => {
    expect(parseArgs(['pnpm', 'run', 'watch'])).toMatchObject({
      command: 'run',
      commandLine: 'pnpm run watch',
    });
    expect(parseArgs(['rsbuild', 'build', '--watch']).commandLine).toBe(
      'rsbuild build --watch'
    );
  });

  it('rejects the retired --debounce before a command and after a deploy directory', () => {
    for (const args of [
      ['--debounce', '250', 'pnpm', 'build'],
      ['--verbose', '--debounce', 'soon', 'pnpm', 'build'],
      ['--debounce'],
      ['--debounce', 'deploy', './dist', '--target', 'worker'],
      ['--debounce', '250', 'watch', './dist', '--target', 'tap-app'],
      ['--debounce=250', 'pnpm', 'build'],
      ['deploy', './dist', '--debounce=250'],
      ['--debounce', '250', 'deploy', './dist'],
      ['deploy', './dist', '--debounce', '250'],
      ['deploy', './dist', '--format', 'json', '--debounce'],
      ['deploy', './dist', '--debounce', '-1', '--target', 'web'],
    ]) {
      expect(() => parseArgs(args)).toThrow('--debounce was removed');
    }
  });

  it('passes --debounce through to the build command', () => {
    expect(
      parseArgs(['--verbose', 'rspack', 'build', '--debounce', '250'])
    ).toMatchObject({
      command: 'run',
      commandLine: 'rspack build --debounce 250',
      verbose: true,
    });
  });

  it('accepts a metadata sidecar before a run command and after a deploy directory', () => {
    expect(
      parseArgs(['--metadata', './dist/zephyr-publication.json', 'pnpm', 'build'])
    ).toMatchObject({
      command: 'run',
      commandLine: 'pnpm build',
      metadataPath: './dist/zephyr-publication.json',
    });
    expect(
      parseArgs([
        'deploy',
        './dist',
        '--target',
        'web',
        '--metadata',
        './dist/zephyr-publication.json',
      ])
    ).toMatchObject({
      command: 'deploy',
      target: 'web',
      metadataPath: './dist/zephyr-publication.json',
    });
  });

  it('rejects a metadata flag without a sidecar path', () => {
    expect(() => parseArgs(['deploy', './dist', '--metadata'])).toThrow(
      '--metadata requires a JSON sidecar path'
    );
  });

  it('rejects an unsupported directory-command target instead of silently dropping it', () => {
    expect(() => parseArgs(['deploy', './dist', '--target', 'unknown-target'])).toThrow(
      'Unsupported Zephyr build target: unknown-target'
    );
  });

  it('rejects an unsupported leading target instead of silently defaulting to web', () => {
    expect(() => parseArgs(['--target', 'unknown-target', 'pnpm', 'build'])).toThrow(
      'Unsupported Zephyr build target: unknown-target'
    );
  });
});

describe('parseArgs doctor', () => {
  it('defaults to the current directory and text output', () => {
    expect(parseArgs(['doctor'])).toMatchObject({
      command: 'doctor',
      directory: '.',
      format: 'text',
    });
  });

  it('accepts an optional directory and JSON output', () => {
    expect(parseArgs(['doctor', './apps/host', '--format', 'json'])).toMatchObject({
      command: 'doctor',
      directory: './apps/host',
      format: 'json',
    });
  });

  it('rejects unsupported doctor formats and flags', () => {
    expect(() => parseArgs(['doctor', '--format', 'yaml'])).toThrow(
      '--format must be either json or text'
    );
    expect(() => parseArgs(['doctor', '--write'])).toThrow(
      'Unknown doctor option: --write'
    );
  });
});

describe('parseArgs doctor --online', () => {
  it('stays offline unless --online is given', () => {
    expect(parseArgs(['doctor'])).not.toHaveProperty('online');
    expect(parseArgs(['doctor'])).not.toHaveProperty('timeoutMs');
  });

  it('accepts --online with a directory, a format and a timeout', () => {
    expect(
      parseArgs(['doctor', './app', '--online', '--timeout', '2500', '--format', 'json'])
    ).toMatchObject({
      command: 'doctor',
      directory: './app',
      format: 'json',
      online: true,
      timeoutMs: 2500,
    });
  });

  it('rejects a timeout that is missing, not whole, or out of range', () => {
    for (const value of ['0', '-1', '1.5', 'abc', '60001']) {
      expect(() => parseArgs(['doctor', '--online', '--timeout', value])).toThrow(
        '--timeout must be an integer from 1 to 60000'
      );
    }
    expect(() => parseArgs(['doctor', '--online', '--timeout'])).toThrow(
      '--timeout must be an integer'
    );
  });

  it('rejects --timeout without --online', () => {
    expect(() => parseArgs(['doctor', '--timeout', '100'])).toThrow(
      '--timeout can only be used with --online'
    );
  });
});

describe('parseArgs deploy result format', () => {
  it('accepts a json result format for deploy', () => {
    expect(parseArgs(['deploy', './dist', '--format', 'json'])).toMatchObject({
      command: 'deploy',
      directory: './dist',
      format: 'json',
    });
    expect(() => parseArgs(['deploy', './dist', '--format', 'yaml'])).toThrow(
      '--format must be either json or text.'
    );
  });
});

describe('isJsonDeploy', () => {
  it('detects deploy with --format json, before or after other options', () => {
    expect(isJsonDeploy(['deploy', './dist', '--format', 'json'])).toBe(true);
    expect(
      isJsonDeploy(['--target', 'web', 'deploy', './dist', '--format', 'json'])
    ).toBe(true);
  });

  it('detects json deploy after the retired --debounce, so its error stays one JSON document', () => {
    expect(
      isJsonDeploy(['--debounce', '250', 'deploy', './dist', '--format', 'json'])
    ).toBe(true);
    expect(isJsonDeploy(['--debounce', 'deploy', './dist', '--format', 'json'])).toBe(
      true
    );
    expect(isJsonDeploy(['deploy', './dist', '--debounce', '--format', 'json'])).toBe(
      true
    );
  });

  it('ignores other commands and text output', () => {
    expect(isJsonDeploy(['deploy', './dist'])).toBe(false);
    expect(isJsonDeploy(['deploy', 'd', '--format', 'json', '--format', 'text'])).toBe(
      false
    );
    expect(isJsonDeploy(['deploy', './dist', '--format', 'text'])).toBe(false);
    expect(isJsonDeploy(['deploy', '--format', 'json'])).toBe(false);
    expect(isJsonDeploy(['doctor', '.', '--format', 'json'])).toBe(false);
    expect(isJsonDeploy(['npm', 'run', 'deploy', '--format', 'json'])).toBe(false);
  });
});
