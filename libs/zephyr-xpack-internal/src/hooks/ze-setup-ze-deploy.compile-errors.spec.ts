import { rspack } from '@rspack/core';
import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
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
    project = await mkdtemp(path.join(tmpdir(), 'ze-compile-errors-'));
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

  /** Watch the project. Each `next()` waits for one finished compilation. */
  function watch(input: Configuration | Configuration[]) {
    const results: (Error | MultiStats)[] = [];
    let wake = () => undefined as void;
    const watching = bundler(input as Configuration[]).watch(
      { aggregateTimeout: 20 },
      (error, stats) => {
        results.push(error ?? (stats as MultiStats));
        wake();
      }
    );
    return {
      next: async (accept: (stats: MultiStats) => boolean) => {
        for (;;) {
          while (results.length > 0) {
            const result = results.shift();
            if (result instanceof Error) throw result;
            if (result && accept(result)) return;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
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
        await watching.next(passed);
        for (const version of ['version 1', 'version 2']) {
          await write('main', BROKEN);
          await watching.next(failed);
          await write('main', `console.log('${version}');\n`);
          await watching.next(passed);
        }
      } finally {
        await watching.close();
      }

      expect(
        uploads.map((upload) => upload['main.js']?.match(/version \d/)?.[0])
      ).toEqual(['version 0', 'version 1', 'version 2']);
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
            await watching.next(failed);
            for (const version of [1, 2]) {
              await write(broken, `console.log('${broken} ${version}');\n`);
              await watching.next(passed);
              if (version === 2) break;
              await write(broken, BROKEN);
              await watching.next(failed);
            }
          } finally {
            await watching.close();
          }

          const sibling = broken === 'client' ? 'server' : 'client';
          expect(uploads).toHaveLength(2);
          uploads.forEach((upload, index) => {
            expect(Object.keys(upload).sort()).toEqual(['client.js', 'server.js']);
            expect(upload[`${broken}.js`]).toContain(`${broken} ${index + 1}`);
            expect(upload[`${sibling}.js`]).toContain(`${sibling} 0`);
          });
        }
      );
    });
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
