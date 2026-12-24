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
import { isJsonOutput, parseArgs } from './cli';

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

describe('parseArgs tag', () => {
  const app = ['--app', 'host.example-repo.example-org'];
  const branch = ['--branch', 'feat/Example_Branch'];
  const id = '3f7c1e2a-9b4d-4e8a-bc21-5d6f7a8b9c0d';

  it('parses ensure and delete with the raw branch', () => {
    expect(
      parseArgs([
        'tag',
        'ensure',
        'eph-pr-42',
        ...app,
        ...branch,
        '--ci',
        'true',
        '--format',
        'json',
      ])
    ).toMatchObject({
      command: 'tag',
      format: 'json',
      tag: {
        action: 'ensure',
        name: 'eph-pr-42',
        applicationUid: 'host.example-repo.example-org',
        branch: 'feat/Example_Branch',
      },
    });
    expect(
      parseArgs([
        'tag',
        'delete',
        'eph-pr-42',
        ...app,
        ...branch,
        '--ci',
        'true',
        '--id',
        id,
      ])
    ).toMatchObject({ command: 'tag', format: 'text', tag: { action: 'delete', id } });
  });

  it.each([
    [['tag', 'rename', 'eph-pr-42'], 'Unknown tag action'],
    ...[
      'preview-42',
      'eph-pr-0',
      'eph-pr-042',
      'eph-pr-1000000000',
      'eph-pr-*',
      'eph-pr-42-x',
      'EPH-PR-42',
    ].map((name): [string[], string] => [
      ['tag', 'ensure', name, ...app, ...branch, '--ci', 'true'],
      'requires a tag name eph-pr-<pull request number>',
    ]),
    [
      ['tag', 'ensure', 'eph-pr-42', ...branch, '--ci', 'true'],
      'requires --app, --branch',
    ],
    [
      ['tag', 'ensure', 'eph-pr-42', ...app, ...branch, '--ci', 'false'],
      '--ci must be true',
    ],
    [
      ['tag', 'ensure', 'eph-pr-42', '--app', 'Host.Repo.Org', ...branch, '--ci', 'true'],
      '--app must be',
    ],
    [
      ['tag', 'ensure', 'eph-pr-42', '--app', 'host.repo', ...branch, '--ci', 'true'],
      '--app must be',
    ],
    [
      ['tag', 'ensure', 'eph-pr-42', ...app, ...branch, '--ci', 'true', '--id', id],
      'Unknown tag ensure option: --id',
    ],
    [
      ['tag', 'ensure', 'eph-pr-42', ...app, ...branch, ...branch, '--ci', 'true'],
      '--branch can only be given once',
    ],
    [
      ['tag', 'ensure', 'eph-pr-42', ...app, '--branch', '', '--ci', 'true'],
      '--branch requires a value',
    ],
    [
      ['tag', 'delete', 'eph-pr-42', ...app, ...branch, '--ci', 'true'],
      'tag delete requires --id',
    ],
    [
      ['tag', 'delete', 'eph-pr-42', ...app, ...branch, '--ci', 'true', '--id', 'latest'],
      'tag delete requires --id',
    ],
  ])('rejects %j', (args, message) => {
    expect(() => parseArgs(args)).toThrow(message);
  });
});

describe('isJsonOutput', () => {
  it('detects deploy with --format json, before or after other options', () => {
    expect(isJsonOutput(['deploy', './dist', '--format', 'json'])).toBe(true);
    expect(
      isJsonOutput(['--target', 'web', 'deploy', './dist', '--format', 'json'])
    ).toBe(true);
  });

  it('detects json deploy after the retired --debounce, so its error stays one JSON document', () => {
    expect(
      isJsonOutput(['--debounce', '250', 'deploy', './dist', '--format', 'json'])
    ).toBe(true);
    expect(isJsonOutput(['--debounce', 'deploy', './dist', '--format', 'json'])).toBe(
      true
    );
    expect(isJsonOutput(['deploy', './dist', '--debounce', '--format', 'json'])).toBe(
      true
    );
  });
  it('detects tag with --format json', () => {
    expect(isJsonOutput(['tag', 'ensure', 'eph-pr-42', '--format', 'json'])).toBe(true);
    expect(isJsonOutput(['tag', 'bogus', '--format', 'json'])).toBe(true);
    expect(isJsonOutput(['tag', 'ensure', 'eph-pr-42'])).toBe(false);
  });

  it('ignores other commands and text output', () => {
    expect(isJsonOutput(['deploy', './dist'])).toBe(false);
    expect(isJsonOutput(['deploy', 'd', '--format', 'json', '--format', 'text'])).toBe(
      false
    );
    expect(isJsonOutput(['deploy', './dist', '--format', 'text'])).toBe(false);
    expect(isJsonOutput(['deploy', '--format', 'json'])).toBe(false);
    expect(isJsonOutput(['doctor', '.', '--format', 'json'])).toBe(false);
    expect(isJsonOutput(['npm', 'run', 'deploy', '--format', 'json'])).toBe(false);
  });
});
