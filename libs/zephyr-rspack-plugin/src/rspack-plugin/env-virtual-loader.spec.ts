import { rspack } from '@rspack/core';
import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import fs from 'node:fs';
import { SourceMap } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const SPECIFIER = 'env:vars:app.project.org';

describe('envVirtualLoader', () => {
  let root: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'env-virtual-loader-')));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function build(source: string) {
    fs.writeFileSync(path.join(root, 'index.ts'), source);
    const compiler = rspack({
      context: root,
      mode: 'production',
      devtool: 'hidden-source-map',
      entry: './index.ts',
      externals: { [SPECIFIER]: 'var {}' },
      output: { path: path.join(root, 'dist'), filename: 'main.js' },
      module: {
        rules: [
          {
            test: /\.ts$/,
            use: [
              {
                loader: path.join(import.meta.dirname, 'env-virtual-loader.js'),
                options: { specifier: SPECIFIER },
              },
              {
                loader: 'builtin:swc-loader',
                options: { jsc: { parser: { syntax: 'typescript' } } },
              },
            ],
          },
        ],
      },
    });
    await new Promise<void>((resolve, reject) => {
      compiler.run((error, stats) => {
        compiler.close(() => {
          if (error || stats?.hasErrors()) {
            reject(error ?? new Error(stats?.toString()));
          } else {
            resolve();
          }
        });
      });
    });
    const read = (name: string) => fs.readFileSync(path.join(root, 'dist', name), 'utf8');
    return { code: read('main.js'), map: JSON.parse(read('main.js.map')) };
  }

  it.each([
    { name: 'leaves unchanged', region: '"none"', rewritten: false },
    { name: 'rewrites', region: 'process.env.ZE_PUBLIC_REGION', rewritten: true },
  ])(
    'keeps the source map of a TypeScript file it $name',
    async ({ region, rewritten }) => {
      const source = [
        'interface Failure {',
        '  region: string | undefined;',
        '}',
        '',
        `const failure: Failure = { region: ${region} };`,
        'if (Date.now()) {',
        "  throw new Error('original position', { cause: failure });",
        '}',
        '',
      ].join('\n');

      const { code, map } = await build(source);

      expect(code.includes('zeVars.ZE_PUBLIC_REGION')).toBe(rewritten);
      expect(map.sourcesContent).toContain(source);
      const generated = code.split('\n');
      const line = generated.findIndex((text) => text.includes('original position'));
      const column = generated[line].indexOf('throw');
      expect(new SourceMap(map).findEntry(line, column)).toMatchObject({
        originalSource: expect.stringContaining('index.ts'),
        originalLine: 6,
        originalColumn: 2,
      });
    }
  );
});
