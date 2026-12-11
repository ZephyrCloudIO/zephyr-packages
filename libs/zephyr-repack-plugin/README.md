# Zephyr Repack Plugin

<div align="center">

[Zephyr Cloud](https://zephyr-cloud.io) | [Zephyr Docs](https://docs.zephyr-cloud.io/bundlers/repack) | [Discord](https://zephyr-cloud.io/discord) | [Twitter](https://x.com/ZephyrCloudIO) | [LinkedIn](https://www.linkedin.com/company/zephyr-cloud/)

<hr/>
<img src="https://cdn.prod.website-files.com/669061ee3adb95b628c3acda/66981c766e352fe1f57191e2_Opengraph-zephyr.png" alt="Zephyr Logo" />
</div>

A React Native plugin for deploying cross-platform applications built with [React Native](https://reactnative.dev), [Rspack](https://rspack.dev) and [Re.Pack](https://re-pack.dev). This plugin enables Over-The-Air updates capabilities for federated applications and seamless deployment to Zephyr Cloud.

## Get Started

The fastest way to get started is to use `create-zephyr-apps` to generate a new React Native application with Zephyr integration and choose from React Native example:

```bash
npx create-zephyr-apps@latest
```

For more information, please refer to our [documentation](https://docs.zephyr-cloud.io/bundlers/repack) for Repack and also a comprehensive guide to work with Re.Pack [here](https://docs.zephyr-cloud.io/integrations/react-native-repack).

## Installation

Installing the `zephyr-repack-plugin` for your cross-platform application:

```
# npm
npm install --save-dev zephyr-repack-plugin
# yarn
yarn add --dev zephyr-repack-plugin
# pnpm
pnpm add --dev zephyr-repack-plugin
# bun
bun add --dev zephyr-repack-plugin
```

## AI Agent Skills (Optional)

The `zephyr-core` Agent Skill teaches AI coding agents how to set up and debug
this package, with a dedicated
[Re.Pack guide](https://github.com/ZephyrCloudIO/skills/blob/main/skills/zephyr-core/references/integrations/repack.md).
Zephyr does not need it at runtime. Add it to your project with the
[`skills` CLI](https://github.com/vercel-labs/skills):

```sh
npx skills add ZephyrCloudIO/skills --skill zephyr-core
```

Add `--skill zephyr-module-federation` if the application uses Module Federation.

## Usage

### Native target compatibility

This adapter publishes React Native bundles for `ios` and `android` only.
`tap-app` is rejected before Re.Pack resolves remotes or creates a Zephyr build,
because Re.Pack does not produce the generic ESM artifact required by TAP apps.
Use an ESM-capable Zephyr adapter for TAP apps instead.

Hosts that consume per-platform remote environments can use the `${target}` selector
placeholder, for example `"remote": "zephyr:remote.project.org@dev-${target}"` in
`zephyr:dependencies`. An iOS build resolves `dev-ios` and an Android build resolves
`dev-android`.

Using `zephyr-repack-plugin` by wrapping the Rspack configuration:

```js
const { withZephyr } = require('zephyr-repack-plugin');

const config = {/** ...rspack configuration */};

module.exports = withZephyr()(config);
```

With `zephyr-repack-plugin` you can continue to use the previous configuration from [Module Federation configuration](https://module-federation.io) (note that just the configuration, not the plugin). We recommend using the new [Re.Pack Module Federation](https://re-pack.dev/docs/module-federation) as it has better runtime support for cross-platform applications for usage with rspack and react native.

### Using Re.Pack

For usage with Re.Pack you can check out [Re.Pack's docs](https://re-pack.dev/docs/getting-started) - another reference of how to use it is [Callstack's Super App Showcase](https://github.com/callstack/super-app-showcase) and our [Repack Example](https://github.com/ZephyrCloudIO/zephyr-repack-example).

### Configuration for Module Federation

#### Continuation

1. You can continue to use previous configuration from [Module Federation configuration](https://module-federation.io) (note that just the configuration, not the plugin). We recommend using the new [Re.Pack Module Federation](https://re-pack.dev/docs/module-federation) as it has better runtime support for cross-platform applications for usage with rspack and react native.

```js
// rspack.config.js
plugins: [
  new Repack.plugins.ModuleFederationPluginV2({
    // your configuration
  }),
];
```

#### Host app/Consumer example

```js
// rspack.config.js
...
 new Repack.plugins.ModuleFederationPluginV2({
        /**
         * The name of the module is used to identify the module in URLs resolver and imports.
         */
        name: 'MobileHost',
        dts: false,
        remotes: {
          MobileCart: `MobileCart@http://localhost:9000/${platform}/MobileCart.container.js.bundle`,
          MobileInventory: `MobileInventory@http://localhost:9001/${platform}/MobileInventory.container.js.bundle`,
          MobileCheckout: `MobileCheckout@http://localhost:9002/${platform}/MobileCheckout.container.js.bundle`,
          MobileOrders: `MobileOrders@http://localhost:9003/${platform}/MobileOrders.container.js.bundle`,
        },
        /**
         * Shared modules are shared in the share scope.
         * React, React Native and React Navigation should be provided here because there should be only one instance of these modules.
         * Their names are used to match requested modules in this compilation.
         */
        shared: getSharedDependencies({eager: true}),
      }),
...

```

#### MiniApp/Provider example

```js
// rspack.config.js
...
   new Repack.plugins.ModuleFederationPluginV2({
        /**
         * The name of the module is used to identify the module in URLs resolver and imports.
         */
        name: 'MobileCheckout',
        filename: 'MobileCheckout.container.js.bundle',
        dts: false,
        /**
         * This is a list of modules that will be shared between remote containers.
         */
        exposes: {
          './CheckoutSection': './src/components/CheckoutSection',
          './CheckoutSuccessScreen': './src/screens/CheckoutSuccessScreen',
        },
        /**
         * Shared modules are shared in the share scope.
         * React, React Native and React Navigation should be provided here because there should be only one instance of these modules.
         * Their names are used to match requested modules in this compilation.
         */
        shared: getSharedDependencies({eager: STANDALONE}),
      }),
      ...
```

### Environment variables

`withZephyr` rewrites `process.env.ZE_PUBLIC_*` and `import.meta.env.ZE_PUBLIC_*` reads in your app sources (not `node_modules`) into runtime lookups that fall back to the build-time value, and emits `zephyr-manifest.json` next to the bundle. `withZephyr` injects a Module Federation runtime plugin that loads the `zephyr-manifest.json` next to each resolved remote and applies its environment values before the remote's code runs; no setup is needed. With `zephyr-native-cache` registered, the last loaded values are kept for offline starts.

### Runtime manifest

A shell app whose bundle ships inside the native binary can follow a Zephyr tag or environment instead of its build-time remotes. Set `runtimeManifest` to a selector in `zephyr:dependencies` syntax: `@label` for this app's own tag or environment, `app@label` for another app's, with `${target}` replaced by the build platform:

```js
withZephyr({ runtimeManifest: '@production-${target}' })(config);
```

It can also live in `zephyr.config.*` next to `appName` and `remoteDependencies`. Write the selector in plain quotes, not a template literal, so JavaScript does not interpolate `${target}`. The `withZephyr` option wins when both set it:

```js
// zephyr.config.cjs
module.exports = {
  appName: 'mobile-shell',
  runtimeManifest: '@production-${target}',
};
```

The build resolves the label's alias URL (never a version URL). The label must exist, but it needs no version yet: the build that uploads its first version for the platform binds it and warns that the label has no version yet. The build reports a Zephyr error when the label does not exist or points at a version of another platform (fatal in CI or with `ZE_FAIL_BUILD=true`, like other Zephyr configuration errors). Tags and environments belong to an application, so create a new application before its label, either with the API (`POST /v2/organization/{organization}/project/{project}/application`) or with one build without `runtimeManifest`. At runtime, the app's first remote request applies the `zephyr-manifest.json` persisted by the previous launch (its remote overrides and `ZE_PUBLIC_*` values), then refreshes the stored copy in the background; changes made in the dashboard apply on the next launch or `ZephyrNativeCache.reloadApp()`. The first launch, and apps without `zephyr-native-cache` registered, keep the build-time remotes and values. Use separate iOS and Android labels.

### Build Env

`buildEnv` is the config-file form of `ZE_ENV`: the Build Env of the upload, which a tag's **Build Env** condition matches. It is not the name of an application environment. Xcode, Gradle and EAS Build run the bundle command without your shell's variables, so set it in `zephyr.config.*` instead of prefixing commands with `ZE_ENV`. `${target}` is replaced with the build platform:

```js
// zephyr.config.cjs
module.exports = {
  buildEnv: 'production-${target}', // production-ios, production-android
};
```

A non-empty `ZE_ENV` wins over the file, so CI can still pick the Build Env for a single run. The build log names the source: `Using build env: production-ios (from zephyr.config)`. Only the `${target}` placeholder is supported.

The committed field applies to every upload, from any machine and branch, so a local Release build would move a tag whose only condition is "Build Env is `production-ios`". Give the tag an `isCI` or branch condition as well, or set it only for CI builds: `buildEnv: process.env.CI ? 'production-${target}' : undefined`.

## Embedded remotes (first-launch offline)

A fresh install opened without network has no remotes, because they load from the network. Set `embedRemotes` in `zephyr.config.*` to ship a copy of every declared remote inside the iOS/Android app. It is a `zephyr.config.*` option only, not a `withZephyr` option.

```ts
// zephyr.config.ts
import type { ZephyrRepackConfig } from 'zephyr-repack-plugin';

export default { embedRemotes: { exclude: ['analytics'] } } satisfies ZephyrRepackConfig;
```

```js
// zephyr.config.mjs
/** @type {import('zephyr-repack-plugin').ZephyrRepackConfig} */
export default { embedRemotes: true };
```

`true` embeds every remote the host declares; `{ exclude: [...] }` leaves the named remotes out (they behave as today). `false` or no value turns it off, and nothing changes.

**Remotes of remotes.** `depth` (default `1`) sets how many levels to embed: `1` embeds the remotes the host declares, `2` also embeds the remotes those remotes declare (read from their `mf-manifest.json`), and so on. A remote reached twice, shared by two remotes or in a cycle, is embedded once. `exclude` names remotes at any level. A remote below the first level that cannot be embedded is skipped with a build warning naming the remote that declares it, so a broken remote of a remote never fails the host's build. Each level adds its files to the app. On `@module-federation/runtime` older than 2.5, the last `errorLoadRemote` plugin decides the result, so with `depth` above 1 a remote that sets its own `errorLoadRemote` fallback loses it; use runtime 2.5 or newer.

```js
// zephyr.config.cjs
module.exports = { embedRemotes: { depth: 2 } };
```

- **Production builds only.** Other modes skip it.
- **Requires `@callstack/repack` 5.1 or newer**: the runtime loads embedded files through `ScriptManager` hooks. The build fails on older versions. `zephyr-native-cache` is not needed.
- **Same version as the build.** Each remote is downloaded as the build resolved it for the target platform (the `${target}` selector included): its `mf-manifest.json` and every JS file it lists for its container, exposed modules, and shared modules. The files are written where Re.Pack copies local chunks (`--assets-dest` on iOS, the `--bundle-output` directory on Android), so the native build packages them. Each build replaces the files an earlier build left there.
- **The build fails** with `ZE10039` naming the remote when a remote did not resolve, one of its files cannot be downloaded, or two of its files share a name (Re.Pack loads local files by name). Fix it, or add the remote to `exclude`.
- **Do not add your own `ScriptManager.shared.hooks.load` tap.** The plugin loads every script through that hook, and Re.Pack stops at the first tap that loads a script: a tap added before the plugin's turns the embedded fallback off, and one added after it never runs. The other `ScriptManager` hooks are unaffected.

At runtime the embedded copy is the last resort, decided per remote: when the network cannot serve a remote's manifest (or its container), the app logs `[zephyr-embed] <remote>: network unavailable; using the copy embedded in the app` and loads every file of that remote from the app. Versions never mix within a remote. When a remote's manifest loads from the network but one of its chunks fails later, there is no embedded fallback. Remotes below `depth`, and chunks a remote creates that its `mf-manifest.json` does not list, are not embedded.

## Creation command

To create a complete example of a React Native application, with Zephyr enabled, configured, you can use our creation command where you can find most of our examples.

```bash
npx create-zephyr-apps@latest
```

This will create a new React Native application with Zephyr enabled, configured, and ready to use. [Read more about what this command would create here](https://docs.zephyr-cloud.io/bundlers/repack).

## Features

- 📱 Cross-platform React Native support (iOS, Android)
- 🚀 Over-The-Air (OTA) updates for federated applications
- 🏗️ Module Federation support with Re.Pack
- ⚡ Rspack for fast bundling and building
- 🔧 Zero-config setup with minimal configuration
- 📊 Build analytics and monitoring
- 🌐 Global CDN distribution for mobile assets

## Requirements

- React Native 0.70 or higher
- Re.Pack 3.x or higher
- Rspack 0.3 or higher
- Node.js 18 or higher
- Zephyr Cloud account (sign up at [zephyr-cloud.io](https://zephyr-cloud.io))

## Contributing

We welcome contributions! Please read our [contributing guidelines](../../CONTRIBUTING.md) for more information.

## License

Licensed under the Apache-2.0 License. See [LICENSE](LICENSE) for more information.
