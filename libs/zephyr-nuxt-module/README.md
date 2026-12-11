# Zephyr Nuxt Module

A Nuxt module for deploying Nuxt applications with Zephyr Cloud. It uploads the Nitro build output to Zephyr during `nuxt build`.

## Installation

```bash
# npm
npm install --save-dev zephyr-nuxt-module

# yarn
yarn add --dev zephyr-nuxt-module

# pnpm
pnpm add --dev zephyr-nuxt-module

# bun
bun add --dev zephyr-nuxt-module
```

## AI Agent Skills (Optional)

The `zephyr-core` Agent Skill teaches AI coding agents how to set up and debug
this package, with a dedicated
[Nuxt guide](https://github.com/ZephyrCloudIO/skills/blob/main/skills/zephyr-core/references/integrations/nuxt.md).
Zephyr does not need it at runtime. Add it to your project with the
[`skills` CLI](https://github.com/vercel-labs/skills):

```sh
npx skills add ZephyrCloudIO/skills --skill zephyr-core
```

Add `--skill zephyr-module-federation` if the application uses Module Federation.

## Usage

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ['zephyr-nuxt-module'],
});
```

### Options

```ts
export default defineNuxtConfig({
  modules: ['zephyr-nuxt-module'],
  zephyr: {
    // Zephyr build target: 'web', 'ios' or 'android'
    target: 'web',
    // Optional JSON-serializable Module Federation metadata
    mfConfigs: [
      { name: 'shell', filename: 'remotes/shell/remoteEntry.mjs' },
      { name: 'checkout', filename: 'remotes/checkout/remoteEntry.mjs' },
    ],
    federation: [
      { name: 'shell', remote: 'remotes/shell/remoteEntry.mjs' },
      { name: 'checkout', remote: 'remotes/checkout/remoteEntry.mjs' },
    ],
    // Override Nitro output dir (defaults to nitro.options.output.dir)
    outputDir: '.output',
    // Explicit SSR entrypoint (relative to outputDir)
    entrypoint: 'server/index.mjs',
    // Force snapshot type: 'ssr' or 'csr'
    snapshotType: 'ssr',
    // Optional Zephyr build hooks
    // hooks: { onDeployComplete(info) { ... } }
  },
});
```

## Notes

- If no entrypoint is found, the module falls back to a CSR snapshot.
- Entry points are auto-detected from `server/index.mjs`, `server/index.js`, or `server/index.cjs` when not provided.
- Upload logic is skipped during `nuxt prepare` (including `postinstall` hooks).
- `mfConfigs` and `federation` are optional and forwarded unchanged. A complete
  singleton config also fills the legacy `mfConfig` snapshot field.

## License

Licensed under the Apache-2.0 License. See [LICENSE](LICENSE).
