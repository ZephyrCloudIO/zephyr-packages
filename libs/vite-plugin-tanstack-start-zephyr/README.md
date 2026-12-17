# vite-plugin-tanstack-start-zephyr

![Vite compatibility](https://registry.vite.dev/api/badges?package=vite-plugin-tanstack-start-zephyr&tool=vite)

Vite plugin for deploying TanStack Start applications to Zephyr with SSR support.

## Overview

This plugin runs after TanStack Start finishes building, packages the `dist/`
output, and uploads the server and client assets to Zephyr for SSR deployment.

## Installation

```bash
pnpm add -D vite-plugin-tanstack-start-zephyr
```

## AI Agent Skills (Optional)

The `zephyr-core` Agent Skill teaches AI coding agents how to set up and debug
this package, with a dedicated
[TanStack Start guide](https://github.com/ZephyrCloudIO/skills/blob/main/skills/zephyr-core/references/integrations/tanstack-start.md).
Zephyr does not need it at runtime. Add it to your project with the
[`skills` CLI](https://github.com/vercel-labs/skills):

```sh
npx skills add ZephyrCloudIO/skills --skill zephyr-core
```

Add `--skill zephyr-module-federation` if the application uses Module Federation.

## Usage

Add the plugin to your `vite.config.ts`:

```typescript
import { defineConfig } from 'vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import { withZephyr } from 'vite-plugin-tanstack-start-zephyr';

export default defineConfig({
  plugins: [tanstackStart(), withZephyr()],
});
```

## Configuration

The plugin delegates Zephyr app detection and auth to `zephyr-agent`. In most
projects, `withZephyr()` is enough.

### Plugin options

| Option         | Type             | Required | Description                                                              |
| -------------- | ---------------- | -------- | ------------------------------------------------------------------------ |
| `target`       | `string`         | No       | Zephyr build target: `web`, `ios` or `android`.                          |
| `mfConfigs`    | `array`          | No       | Every Module Federation container included in the snapshot.              |
| `federation`   | `array`          | No       | Matching build-stat metadata for each `mfConfigs` entry.                 |
| `outputDir`    | `string`         | No       | Build output root. Defaults to `dist/`.                                  |
| `snapshotType` | `'csr' \| 'ssr'` | No       | Snapshot transport type. Defaults to SSR.                                |
| `entrypoint`   | `string`         | No       | SSR server entry relative to `outputDir`. Defaults to `server/index.js`. |

Example with overrides:

```typescript
withZephyr({
  outputDir: 'dist',
  entrypoint: 'server/index.js',
});
```

A singleton `mfConfigs` entry is also exposed through the legacy `mfConfig` field for
older consumers; multi-container snapshots use only the complete `mfConfigs` array.

## How It Works

1. **Build**: TanStack Start owns and completes its client/server child compilers
2. **Finalize**: The plugin's post-ordered `buildApp` hook waits for framework post-processing
3. **Extract**: The plugin collects the finalized shared output tree once
4. **Upload**: Server, client, public, and prerendered files are uploaded as one snapshot
5. **Deploy**: Files are stored in content-addressable KV storage
6. **Run**: Orchestration worker loads and runs your app on the edge

The plugin never starts TanStack's child compilers itself and refuses to publish when an
environment is incomplete.

## Build Output

The plugin processes TanStack Start's build output:

```
dist/
├── server/           # Server-side code
│   ├── index.js     # Main entry point
│   └── assets/      # Server bundles
└── client/          # Client-side assets
    └── assets/      # Client bundles
```

## Deployment Architecture

Your app runs in Cloudflare's orchestration worker using dynamic worker loaders:

```
Request → Orchestration Worker → Load Your App (Isolate) → Response
```

Features:

- ✅ Multiple versions live simultaneously
- ✅ Content-addressable storage (efficient caching)
- ✅ SSR and API routes support
- ✅ Hot swapping without redeployment
- ✅ Per-version isolation

## Development

### Build Plugin

```bash
cd libs/vite-plugin-tanstack-start-zephyr
pnpm build
```

### Run Tests

```bash
pnpm test
```

### Link Locally

```bash
pnpm link --global
# In your project
pnpm link --global vite-plugin-tanstack-start-zephyr
```

## Requirements

- Node.js version supported by Vite 7 or 8 and TanStack Start 1.x
- TanStack Start 1.0+
- Vite 7 or 8

## License

Apache-2.0

## Related

- [@tanstack/start](https://tanstack.com/start) - TanStack Start framework
- [zephyr-agent](../zephyr-agent) - Core Zephyr upload library
- [vite-plugin-zephyr](../vite-plugin-zephyr) - Static site Vite plugin
