# vite-plugin-vinext-zephyr

<div align="center">

[Zephyr Cloud](https://zephyr-cloud.io) | [Zephyr Docs](https://docs.zephyr-cloud.io) | [Discord](https://zephyr-cloud.io/discord) | [Twitter](https://x.com/ZephyrCloudIO) | [LinkedIn](https://www.linkedin.com/company/zephyr-cloud/)

<hr/>
<img src="https://cdn.prod.website-files.com/669061ee3adb95b628c3acda/66981c766e352fe1f57191e2_Opengraph-zephyr.png" alt="Zephyr Logo" />
</div>

A Vite plugin for deploying Vinext applications with Zephyr Cloud.

## Installation

```bash
pnpm add --save-dev vite-plugin-vinext-zephyr
```

## AI Agent Skills (Optional)

The `zephyr-core` Agent Skill teaches AI coding agents how to set up and debug
this package, with a dedicated
[Vinext guide](https://github.com/ZephyrCloudIO/skills/blob/main/skills/zephyr-core/references/integrations/vinext.md).
Zephyr does not need it at runtime. Add it to your project with the
[`skills` CLI](https://github.com/vercel-labs/skills):

```sh
npx skills add ZephyrCloudIO/skills --skill zephyr-core
```

Add `--skill zephyr-module-federation` if the application uses Module Federation.

## Usage

Add the plugin after `vinext()` in your `vite.config.ts`:

```ts
import { defineConfig } from 'vite';
import vinext from 'vinext';
import { cloudflare } from '@cloudflare/vite-plugin';
import { withZephyr } from 'vite-plugin-vinext-zephyr';

export default defineConfig({
  plugins: [
    vinext(),
    cloudflare({
      viteEnvironment: {
        name: 'rsc',
        childEnvironments: ['ssr'],
      },
    }),
    withZephyr(),
  ],
});
```

## Options

```ts
withZephyr({
  outputDir: 'dist',
  entrypoint: 'server/index.js',
  hooks: {},
});
```

- `outputDir` - Build output directory. Defaults to `dist`.
- `target` - Optional Zephyr build target: `web`, `ios` or `android`.
- `mfConfigs` - Every Module Federation container included in the snapshot.
- `federation` - Matching build-stat metadata for each `mfConfigs` entry.
- `snapshotType` - `'csr'` or `'ssr'`. Defaults to SSR.
- `entrypoint` - Optional server entrypoint relative to output directory for an SSR
  snapshot. Auto-detected when SSR is selected.
- `hooks` - Optional Zephyr deployment lifecycle hooks.

A singleton `mfConfigs` entry is also exposed through the legacy `mfConfig` field for
older consumers; multi-container snapshots use only the complete `mfConfigs` array.

## Entrypoint Auto-Detection

The plugin waits for Vinext's post-ordered `buildApp` phase, verifies every Vite child
environment completed, then scans the finalized output tree. This includes the generated
RSC manifest and Worker-compatible import cleanup. CSR transport does not inspect a
server entry.
When `snapshotType: 'ssr'` is selected and `entrypoint` is not provided, it resolves
JavaScript, ESM, and CommonJS entries from:

1. `dist/server/index.js` for App Router builds.
2. `dist/<worker-dir>/index.*` when `<worker-dir>` contains `wrangler.json` or
   `wrangler.jsonc` (Pages Router builds).

## License

Apache-2.0
