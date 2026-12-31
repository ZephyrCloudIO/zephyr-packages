import { rspack } from '@rspack/core';
import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import webpack, { type Configuration, type MultiStats } from 'webpack';
import { ZeErrors, ZephyrError, type ZephyrEngine } from 'zephyr-agent';
import type { ZeBuildAssetsMap } from 'zephyr-edge-contract';
import { XPackBuildCoordinator } from '../xpack-extract/xpack-build-coordinator';
import { setupZeDeploy } from './ze-setup-ze-deploy';

rs.mock('../federation-dashboard-legacy/get-build-stats', () => ({
  getBuildStats: rs.fn(async () => ({ version: 'snapshot', app: { buildId: 'build' } })),
  getModuleFederationConfigs: rs.fn(() => []),
}));

type MultiWatching = { watchings: { invalidate: () => void }[] };

const SKIPPED = 'Zephyr did not deploy this build because';
const BROKEN = "import './does-not-exist';\n";

// Rspack has the compiler API of webpack, so one suite covers both.
const bundlers = [
  { name: 'rspack', bundler: rspack as unknown as typeof webpack },
  { name: 'webpack', bundler: webpack },
];

describe.each(bundlers)('$name compilation with errors', ({ bundler }) => {
  let project: string;
  let engine: ZephyrEngine;
  let uploads: Record<string, string>[];
  let printed: () => string;

  beforeEach(async () => {
    // Rspack reports real paths, and the temporary directory of macOS is a symlink.
    project = await mkdtemp(path.join(await realpath(tmpdir()), 'ze-compile-errors-'));
    uploads = [];
    const calls = (['log', 'warn', 'error'] as const).map((method) =>
      rs.spyOn(console, method).mockImplementation(() => undefined)
    );
    printed = () => calls.flatMap((spy) => spy.mock.calls.flat()).join('\n');

    const state = { active: true };
    engine = {
      application_uid: 'compile.errors.test',
      env: { target: 'web' },
      buildProperties: { output: './dist' },
      application_configuration: Promise.resolve({}),
      get hasActiveBuild() {
        return state.active;
      },
      start_new_build: rs.fn(async () => {
        state.active = true;
      }),
      upload_assets: rs.fn(async ({ assetsMap }: { assetsMap: ZeBuildAssetsMap }) => {
        uploads.push(
          Object.fromEntries(
            Object.values(assetsMap).map((asset) => [asset.path, String(asset.buffer)])
          )
        );
      }),
      build_finished: rs.fn(async () => {
        state.active = false;
      }),
      build_failed: rs.fn(async () => {
        state.active = false;
      }),
    } as unknown as ZephyrEngine;
  });

  afterEach(async () => {
    rs.restoreAllMocks();
    await rm(project, { recursive: true, force: true });
  });

  const write = (name: string, source: string) =>
    writeFile(path.join(project, `${name}.js`), source);

  /**
   * The deployed versions. A watcher can compile one change twice, or read a file before
   * its content is written: ignore repeats and empty files.
   */
  const versions = (name: string) =>
    uploads
      .map((upload) => upload[`${name}.js`]?.match(/(?:version|client|server) \d/)?.[0])
      .filter(Boolean)
      .filter((version, index, all) => version !== all[index - 1]);

  function config(
    name: string,
    options: Partial<Parameters<typeof setupZeDeploy>[0]> = {}
  ): Configuration {
    return {
      name,
      mode: 'development',
      devtool: false,
      context: project,
      entry: path.join(project, `${name}.js`),
      output: { path: path.join(project, 'dist'), filename: `${name}.js` },
      plugins: [
        {
          apply: (compiler: never) =>
            setupZeDeploy(
              { pluginName: 'ZePlugin', zephyr_engine: engine, ...options },
              compiler
            ),
        },
      ],
    };
  }

  function coordinated(failBuild: boolean, parallelism: number) {
    const coordinator = new XPackBuildCoordinator(engine, [
      { name: 'client' },
      { name: 'server' },
    ]);
    const configs = ['client', 'server'].map((participant) =>
      config(participant, { coordinator, participant, failBuild })
    );
    return Object.assign(configs, { parallelism });
  }

  /** Run one build. A fatal hook error rejects, as it does in a bundler CLI. */
  function build(input: Configuration | Configuration[]): Promise<MultiStats> {
    return new Promise((resolve, reject) => {
      const compiler = bundler(input as Configuration[]);
      compiler.run((error, stats) => {
        compiler.close(() => (error ? reject(error) : resolve(stats as MultiStats)));
      });
    });
  }

  /** Watch the project until `close()`. */
  function watch(input: Configuration | Configuration[]) {
    let fatal: Error | undefined;
    let errors = 0;
    const watching = bundler(input as Configuration[]).watch(
      { aggregateTimeout: 20 },
      (error, stats) => {
        fatal ??= error ?? undefined;
        if (stats && failed(stats as MultiStats)) errors += 1;
      }
    );
    /** A fatal hook error stops the compiler, so it ends the wait. */
    const waitFor = async (condition: () => boolean, timeout = Infinity) => {
      const end = Date.now() + timeout;
      while (!condition()) {
        if (fatal) throw fatal;
        if (Date.now() > end) return false;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return true;
    };
    /**
     * Save a file until the condition is true. Under load, Rspack can miss a change that
     * is saved between the end of a compilation and the start of its watcher.
     */
    const save = async (name: string, source: string, condition: () => boolean) => {
      do {
        await write(name, source);
      } while (!(await waitFor(condition, 1_000)));
    };
    return {
      waitFor,
      save,
      errors: () => errors,
      /** Compile one compiler again without a changed file. */
      invalidate: (name: string) => {
        const index = (input as Configuration[]).findIndex((item) => item.name === name);
        (watching as MultiWatching).watchings[index].invalidate();
      },
      saveBroken: (name: string) => {
        const before = errors;
        return save(name, BROKEN, () => errors > before);
      },
      saveVersion: (name: string, version: string) =>
        save(
          name,
          `console.log('${version}');\n`,
          () => versions(name).at(-1) === version
        ),
      close: () =>
        new Promise<void>((resolve) => {
          watching?.close(() => resolve());
        }),
    };
  }

  const failed = (stats: MultiStats) =>
    stats.hasErrors() &&
    stats.toString({ all: false, errors: true }).includes('does-not-exist');
  const passed = (stats: MultiStats) => !stats.hasErrors();

  describe.each([false, true])('with failBuild %s', (failBuild) => {
    it.each([false, true])(
      'keeps the errors of a build and does not deploy it (wait_for_index_html: %s)',
      async (wait_for_index_html) => {
        await write('main', BROKEN);

        const stats = await build(config('main', { failBuild, wait_for_index_html }));

        expect(failed(stats)).toBe(true);
        expect(uploads).toEqual([]);
        expect(engine.build_failed).toHaveBeenCalledTimes(1);
        expect(printed().split(SKIPPED)).toHaveLength(2);
      }
    );

    it('deploys each correction in watch mode', async () => {
      await write('main', "console.log('version 0');\n");
      const watching = watch(config('main', { failBuild }));
      try {
        await watching.waitFor(() => uploads.length > 0);
        for (const version of ['version 1', 'version 2']) {
          await watching.saveBroken('main');
          await watching.saveVersion('main', version);
        }
      } finally {
        await watching.close();
      }

      expect(versions('main')).toEqual(['version 0', 'version 1', 'version 2']);
    });

    describe.each([1, 2])('in a coordinated build with parallelism %s', (parallelism) => {
      it.each(['client', 'server'])(
        'keeps the errors of the %s and publishes no snapshot',
        async (broken) => {
          await write('client', "console.log('client');\n");
          await write('server', "console.log('server');\n");
          await write(broken, BROKEN);

          const stats = await build(coordinated(failBuild, parallelism));

          expect(failed(stats)).toBe(true);
          expect(uploads).toEqual([]);
          expect(engine.build_failed).toHaveBeenCalledTimes(1);
          expect(await readdir(path.join(project, 'dist'))).toContain(
            broken === 'client' ? 'server.js' : 'client.js'
          );
        }
      );

      it.each(['client', 'server'])(
        'publishes a complete snapshot after each correction of the %s',
        async (broken) => {
          await write('client', "console.log('client 0');\n");
          await write('server', "console.log('server 0');\n");
          await write(broken, BROKEN);
          const watching = watch(coordinated(failBuild, parallelism));
          try {
            await watching.saveBroken(broken);
            await watching.saveVersion(broken, `${broken} 1`);
            await watching.saveBroken(broken);
            await watching.saveVersion(broken, `${broken} 2`);
          } finally {
            await watching.close();
          }

          const sibling = broken === 'client' ? 'server' : 'client';
          for (const upload of uploads) {
            expect(Object.keys(upload).sort()).toEqual(['client.js', 'server.js']);
          }
          expect(versions(broken)).toEqual([`${broken} 1`, `${broken} 2`]);
          expect(versions(sibling)).toEqual([`${sibling} 0`]);
        }
      );
    });
  });

  it('does not publish a sibling that compiled an older version of a shared file', async () => {
    const shared = (version: string) =>
      `exports.version = '${version}'; exports.marker = true;\n`;
    await write('shared', shared('version 0'));
    await write('extra', shared('extra 0'));
    const source = "require('./shared'); require('./extra');\n";
    await write('client', `${source}${BROKEN.replace(/import (.*);/, 'require($1);')}`);
    await write('server', source);

    // Hold the first server compilation after it read the shared files.
    let release = () => undefined as void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const configs = coordinated(true, 2);
    configs[1].plugins?.unshift({
      apply: (compiler) => {
        compiler.hooks.thisCompilation.tap('Hold', (compilation) => {
          compilation.hooks.processAssets.tapPromise('Hold', () => held);
        });
      },
    });
    let client: string | undefined;
    configs[0].plugins?.push({
      apply: (compiler) => {
        compiler.hooks.done.tap('Client', (stats) => {
          client = stats.hasErrors()
            ? 'errors'
            : readFileSync(path.join(project, 'dist', 'client.js'), 'utf8');
        });
      },
    });

    const watching = watch(configs);
    try {
      await watching.waitFor(() => client === 'errors');
      await write('client', source);
      for (const [name, version] of [
        ['extra', 'extra 1'],
        ['shared', 'version 1'],
      ]) {
        await watching.save(name, shared(version), () => !!client?.includes(version));
      }
      release();
      await watching.waitFor(() => uploads.length > 0);
    } finally {
      release();
      await watching.close();
    }

    for (const upload of uploads) {
      for (const name of ['client.js', 'server.js']) {
        expect(upload[name]).toContain('version 1');
        expect(upload[name]).toContain('extra 1');
      }
    }
  });

  it('deploys a correction after an invalidation without a file name', async () => {
    await write('client', "console.log('client 0');\n");
    await write('server', BROKEN);
    // A watcher reports new files again, which compiles the client a second time.
    for (const name of ['client.js', 'server.js']) {
      await utimes(path.join(project, name), new Date(0), new Date(0));
    }
    const watching = watch(coordinated(true, 2));
    try {
      await watching.waitFor(() => watching.errors() === 1);
      watching.invalidate('server');
      await watching.waitFor(() => watching.errors() === 2);
      await watching.saveVersion('server', 'server 1');
    } finally {
      await watching.close();
    }

    expect(versions('client')).toEqual(['client 0']);
    expect(versions('server')).toEqual(['server 1']);
  });

  it('does not wait for a sibling that uses a changed file only for its cache', async () => {
    const settings = (version: string) => `exports.settings = '${version}';\n`;
    const client = (version: string) => `require('./settings'); '${version}';\n`;
    await write('settings', settings('settings 0'));
    await write('client', client('client 0'));
    await write('server', "console.log('server 0');\n");
    const configs = coordinated(true, 2);
    configs[1].plugins?.unshift({
      apply: (compiler) => {
        compiler.hooks.thisCompilation.tap('Cache', (compilation) => {
          compilation.buildDependencies.add(path.join(project, 'settings.js'));
        });
      },
    });
    const published = (version: string) => () =>
      !!uploads.at(-1)?.['client.js']?.includes(version);

    const watching = watch(configs);
    try {
      await watching.waitFor(published('client 0'));
      for (const version of [1, 2]) {
        const [setting, source] = [`settings ${version}`, `client ${version}`];
        await watching.save('settings', settings(setting), published(setting));
        await watching.save('client', client(source), published(source));
      }
    } finally {
      await watching.close();
    }

    expect(Object.keys(uploads.at(-1) ?? {}).sort()).toEqual(['client.js', 'server.js']);
  });

  it.each([false, true])(
    'keeps the policy for a failed deployment (failBuild: %s)',
    async (failBuild) => {
      await write('main', "console.log('main');\n");
      const outage = new ZephyrError(ZeErrors.ERR_DEPLOY_LOCAL_BUILD, {
        message: 'upload refused',
      });
      rs.mocked(engine.upload_assets).mockRejectedValueOnce(outage);

      const result = build(config('main', { failBuild }));

      if (failBuild) {
        await expect(result).rejects.toThrow('upload refused');
      } else {
        expect(passed(await result)).toBe(true);
        expect(printed()).toContain('upload refused');
      }
      expect(printed()).not.toContain(SKIPPED);
    }
  );
});
