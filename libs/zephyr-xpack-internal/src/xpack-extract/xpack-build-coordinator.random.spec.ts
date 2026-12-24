import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';
import * as actualFs from 'node:fs' with { rstest: 'importActual' };
import * as actualFsPromises from 'node:fs/promises' with { rstest: 'importActual' };
import type { ZephyrEngine } from 'zephyr-agent';
import type { ZephyrBuildStats } from 'zephyr-edge-contract';
import { XPackBuildCoordinator } from './xpack-build-coordinator';

const { files, waiting, wait } = rs.hoisted(() => {
  const waiting: (() => void)[] = [];
  return {
    files: new Map<string, { mtimeMs: number; version: number; broken: boolean }>(),
    /** Requests that a random step completes later. */
    waiting,
    wait: () => new Promise<void>((resolve) => waiting.push(resolve)),
  };
});

rs.mock('node:fs', () => ({
  ...actualFs,
  statSync: (path: string) => ({ isFile: () => true, ...files.get(path) }),
}));

rs.mock('node:fs/promises', () => ({
  ...actualFsPromises,
  stat: async (path: string) => {
    if (path === '/shared') await wait();
    return { isFile: () => true, mtimeMs: files.get(path)?.mtimeMs ?? 0 };
  },
}));

const SEEDS = Number(process.env['COORDINATOR_SEEDS'] ?? 300);

/** A small deterministic generator, so that a failed seed can run again. */
function random(seed: number) {
  let state = seed + 1;
  return (limit: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % limit;
  };
}

interface Compiler {
  name: string;
  sources: string[];
  generation: number;
  state: 'idle' | 'queued' | 'running' | 'finishing';
  read: Record<string, number>;
  broken: boolean;
  changed?: string;
  startedAt: number;
}

/**
 * Runs a MultiCompiler in watch mode as a model: random saves, starts and finishes. An
 * upload completes at once, because the coordinator does not support a save during one.
 */
async function simulate(seed: number, parallelism: number) {
  const next = random(seed);
  const trace: string[] = [];
  let now = 1_000;
  rs.spyOn(Date, 'now').mockImplementation(() => now);
  files.clear();
  waiting.length = 0;
  for (const path of ['/client', '/server', '/shared']) {
    files.set(path, { mtimeMs: 0, version: 0, broken: next(4) === 0 });
  }

  const published: Record<string, Record<string, number>>[] = [];
  const engine = {
    application_uid: 'random.test',
    buildProperties: { output: './dist' },
    env: { target: 'web' },
    start_new_build: wait,
    upload_assets: async ({ assetsMap }: { assetsMap: Record<string, any> }) => {
      const snapshot = Object.fromEntries(
        Object.values(assetsMap).map((asset) => [asset.path, JSON.parse(asset.buffer)])
      );
      trace.push(`publish ${JSON.stringify(snapshot)}`);
      published.push(snapshot);
    },
    build_finished: async () => undefined,
    build_failed: async () => undefined,
  } as unknown as ZephyrEngine;
  const compilers: Compiler[] = ['client', 'server'].map((name) => ({
    name,
    sources: [`/${name}`, '/shared'],
    generation: 0,
    state: 'queued',
    read: {},
    broken: false,
    startedAt: 0,
  }));
  const coordinator = new XPackBuildCoordinator(engine, compilers);
  const errors: unknown[] = [];

  const invalidate = (compiler: Compiler, path: string) => {
    trace.push(`invalid ${compiler.name} ${path}`);
    compiler.state = 'queued';
    coordinator.invalidateParticipant(compiler.name, path);
  };
  const save = (path: string, broken: boolean) => {
    now += 1;
    const file = files.get(path);
    if (!file) return;
    // The clock of the file system can differ from the clock of the process.
    const mtimeMs = now + next(5) - 2;
    Object.assign(file, { mtimeMs, version: file.version + 1, broken });
    trace.push(`save ${path} v${file.version}${broken ? ' broken' : ''}`);
    for (const compiler of compilers) {
      if (!compiler.sources.includes(path)) continue;
      if (compiler.state === 'idle') invalidate(compiler, path);
      else if (compiler.state !== 'queued') compiler.changed ??= path;
    }
  };
  const start = (compiler: Compiler) => {
    now += 1;
    trace.push(`start ${compiler.name} ${compiler.generation}`);
    compiler.state = 'running';
    compiler.startedAt = now;
    coordinator.beginParticipant(compiler.name, compiler.generation);
    const sources = compiler.sources.map((path) => [path, files.get(path)] as const);
    compiler.broken = sources.some(([, file]) => file?.broken);
    compiler.read = Object.fromEntries(
      sources.map(([path, file]) => [path, file?.version ?? -1])
    );
  };
  const finish = async (compiler: Compiler) => {
    trace.push(`finish ${compiler.name} ${compiler.generation} ${compiler.broken}`);
    compiler.state = 'finishing';
    const { name, generation } = compiler;
    if (compiler.broken) {
      coordinator.skipParticipant(name, new Error('compile errors'));
    } else {
      const buffer = JSON.stringify(compiler.read);
      await coordinator.prepareParticipant(name, generation);
      await coordinator.contribute({
        participant: name,
        generation,
        assetsMap: {
          [name]: { path: name, hash: name, extname: '', size: 1, buffer },
        },
        buildStats: { app: {} } as ZephyrBuildStats,
        dependencyPaths: {
          fileDependencies: compiler.sources,
          contextDependencies: [],
          missingDependencies: [],
          buildDependencies: [],
        },
      });
    }
    await new Promise((resolve) => setImmediate(resolve));
    trace.push(`done ${name} ${generation}`);
    compiler.generation += 1;
    compiler.state = 'idle';
    // The watcher starts now. It reports each file that is newer than the compilation.
    const changed =
      compiler.changed ??
      compiler.sources.find(
        (path) => (files.get(path)?.mtimeMs ?? 0) > compiler.startedAt
      );
    compiler.changed = undefined;
    if (changed) invalidate(compiler, changed);
  };

  /** Run one random step of the bundler. Returns false when nothing can run. */
  const step = async () => {
    const running = compilers.filter(({ state }) => state === 'running');
    const active = compilers.filter(
      ({ state }) => state === 'running' || state === 'finishing'
    );
    const queued = compilers.filter(({ state }) => state === 'queued');
    const actions = [
      ...running.map((compiler) => () => {
        finish(compiler).catch((error) => errors.push(error));
      }),
      ...(active.length < parallelism ? queued : []).map(
        (compiler) => () => start(compiler)
      ),
      ...waiting.map((complete) => () => {
        waiting.splice(waiting.indexOf(complete), 1);
        complete();
      }),
    ];
    actions[next(actions.length || 1)]?.();
    // Promise continuations always finish before the next event of the bundler.
    await new Promise((resolve) => setImmediate(resolve));
    return actions.length > 0 || active.length > 0;
  };

  const settle = async () => {
    while (errors.length === 0 && (await step()));
  };

  for (let event = 0; event < 30 && errors.length === 0; event++) {
    const repeated = compilers[next(2)];
    if (next(10) === 0 && repeated.state === 'idle') {
      // A watcher can report an old change again.
      invalidate(repeated, repeated.sources[next(2)]);
    } else if (next(3) === 0) {
      save(['/client', '/server', '/shared'][next(3)], next(3) === 0);
    } else {
      await step();
    }
  }
  await settle();
  for (const [path, { broken }] of files) if (broken) save(path, false);
  await settle();

  const current = (compiler: Compiler) =>
    Object.fromEntries(compiler.sources.map((path) => [path, files.get(path)?.version]));
  return {
    trace,
    errors,
    published,
    expected: Object.fromEntries(compilers.map((item) => [item.name, current(item)])),
  };
}

describe('XPackBuildCoordinator with random event orders', () => {
  beforeEach(() => {
    rs.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => rs.restoreAllMocks());

  it.each([1, 2])(
    'publishes complete snapshots and the last sources (parallelism %s)',
    async (parallelism) => {
      for (let seed = 0; seed < SEEDS; seed++) {
        const { trace, errors, published, expected } = await simulate(seed, parallelism);
        const context = `seed ${seed}\n${trace.join('\n')}`;

        expect(errors, context).toEqual([]);
        for (const snapshot of published) {
          expect(Object.keys(snapshot).sort(), context).toEqual(['client', 'server']);
        }
        expect(published.at(-1), context).toEqual(expected);
      }
    }
  );
});
