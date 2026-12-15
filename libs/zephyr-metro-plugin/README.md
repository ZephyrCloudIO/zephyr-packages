# Zephyr Metro Plugin

<div align="center">

[Zephyr Cloud](https://zephyr-cloud.io) | [Zephyr Docs](https://docs.zephyr-cloud.io/bundlers/metro) | [Discord](https://zephyr-cloud.io/discord) | [Twitter](https://x.com/ZephyrCloudIO) | [LinkedIn](https://www.linkedin.com/company/zephyr-cloud/)

<hr/>
<img src="https://cdn.prod.website-files.com/669061ee3adb95b628c3acda/66981c766e352fe1f57191e2_Opengraph-zephyr.png" alt="Zephyr Logo" />
</div>

A React Native Metro bundler plugin for deploying cross-platform applications with Zephyr Cloud. This plugin integrates seamlessly with Metro bundler and React Native to enable Over-The-Air (OTA) updates, Module Federation, and seamless deployment to Zephyr Cloud.

## Get Started

For setup instructions, see [TESTING.md](./TESTING.md) or refer to our [documentation](https://docs.zephyr-cloud.io/bundlers/metro) for Metro and comprehensive guides for React Native integration.

## Installation

Installing the `zephyr-metro-plugin` for your React Native application:

```bash
# npm
npm install --save-dev zephyr-metro-plugin @module-federation/metro

# yarn
yarn add --dev zephyr-metro-plugin @module-federation/metro

# pnpm
pnpm add --dev zephyr-metro-plugin @module-federation/metro

# bun
bun add --dev zephyr-metro-plugin @module-federation/metro
```

## AI Agent Skills (Optional)

The `zephyr-core` Agent Skill teaches AI coding agents how to set up and debug
this package, with a dedicated
[Metro guide](https://github.com/ZephyrCloudIO/skills/blob/main/skills/zephyr-core/references/integrations/metro.md).
Zephyr does not need it at runtime. Add it to your project with the
[`skills` CLI](https://github.com/vercel-labs/skills):

```sh
npx skills add ZephyrCloudIO/skills --skill zephyr-core
```

Add `--skill zephyr-module-federation` if the application uses Module Federation.

## Usage

Publication commands using `@module-federation/metro@2.9.0` require React 19,
React Native 0.79 or newer, `@babel/types` at `>=7.25.0 <8.0.0`, and `metro`,
`metro-config`, `metro-file-map`, `metro-resolver`, and `metro-source-map`
versions `>=0.82.1 <0.83.0`.

### Basic Configuration

The Metro plugin provides two main integration points depending on your setup:

#### 1. Using `withZephyr` Config Wrapper

For Metro configuration file integration:

`withZephyr` is configuration-only. It does not register a CLI command or upload
artifacts by itself. Register one of the command integrations below to publish.
It configures Zephyr only inside those commands, for their `--platform`, or when
`target` is set; see [Target platform](#target-platform).

```javascript
// metro.config.js
const { getDefaultConfig } = require('@react-native/metro-config');
const { withModuleFederation } = require('@module-federation/metro');
const { withZephyr } = require('zephyr-metro-plugin');

const baseConfig = getDefaultConfig(__dirname);

module.exports = withZephyr({
  remotes: {
    SharedComponents: 'SharedComponents@http://localhost:9000/remoteEntry.js',
  },
})(
  withModuleFederation(baseConfig, {
    name: 'MyApp',
  })
);
```

#### 2. React Native CLI commands

Register `bundle-mf-host` and `bundle-mf-remote` while preserving existing CLI
configuration:

```javascript
// react-native.config.js
const { zephyrMetroReactNativeCli } = require('zephyr-metro-plugin');

module.exports = {
  commands: [...zephyrMetroReactNativeCli().commands],
};
```

Run a publication command with the target platform, for example:

```bash
npx react-native bundle-mf-remote --platform <platform>
```

`withZephyr` in `metro.config.js` follows the command's `--platform`.

#### 3. Using Command Wrapper

For CLI-level integration with custom bundling commands:

```javascript
const { zephyrCommandWrapper } = require('zephyr-metro-plugin');

// Wrap your Metro bundling function
const wrappedBundleCommand = zephyrCommandWrapper(
  originalBundleFunction,
  loadMetroConfig,
  updateManifest
);
```

### RNEF command integration

`zephyrMetroRNEFPlugin` loads `@module-federation/metro` from the consuming
project. Install the matching release in that project before registering the
RNEF plugin:

```bash
pnpm add --save-dev @module-federation/metro@2.9.0
```

```javascript
// rnef.config.mjs
import { zephyrMetroRNEFPlugin } from 'zephyr-metro-plugin';

export default {
  plugins: [zephyrMetroRNEFPlugin()],
};
```

### Module Federation Configuration

The plugin works with Metro's Module Federation setup. Configure your federated modules.

> **Note:** Module Federation `exposes` configuration requires [@callstack/repack](https://re-pack.dev/) or a similar Metro Module Federation solution. This plugin handles the Zephyr Cloud deployment and OTA update aspects, while Re.Pack provides the underlying Module Federation runtime for React Native.

#### Host Application Example

```javascript
// metro.config.js
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const { withZephyr } = require('zephyr-metro-plugin');

const baseConfig = getDefaultConfig(__dirname);

module.exports = (async () => {
  const zephyrConfig = await withZephyr({
    name: 'MobileHost',
    remotes: {
      MobileCart: 'MobileCart@http://localhost:9000/ios/MobileCart.bundle',
      MobileCheckout: 'MobileCheckout@http://localhost:9001/ios/MobileCheckout.bundle',
    },
  })(baseConfig);

  return mergeConfig(baseConfig, zephyrConfig);
})();
```

#### Remote/Mini-App Example

```javascript
// metro.config.js
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const { withZephyr } = require('zephyr-metro-plugin');

const baseConfig = getDefaultConfig(__dirname);

module.exports = (async () => {
  const zephyrConfig = await withZephyr({
    name: 'MobileCart',
  })(baseConfig);

  return mergeConfig(baseConfig, zephyrConfig);
})();
```

### Target platform

The plugin supports only native iOS and Android bundles. `target: 'tap-app'` is
rejected before Metro resolves remotes or uploads assets, because Metro does not
produce the generic ESM artifact that TAP apps require. Use an ESM-capable Zephyr
adapter for TAP apps instead.

`withZephyr` configures Metro only inside a Zephyr bundle command
(`bundle-mf-host` or `bundle-mf-remote` from the command integrations above), for
that command's `--platform`. One `metro.config.js` serves both platforms:

```bash
npx react-native bundle-mf-remote --platform ios     # iOS remotes, iOS bundle
npx react-native bundle-mf-remote --platform android # Android remotes, Android bundle
```

Outside a Zephyr bundle command (`react-native start`, `expo start`, a plain
`react-native bundle`) and without `target`, `withZephyr()` does not sign in,
contact Zephyr, resolve remotes or write `assets/zephyr-manifest.json`, and the dev
server keeps the remotes from your Metro config. It only installs the
`ZE_PUBLIC_*` rewrite, with reads compiled to their build-time values (see
[Environment Variables](#environment-variables)); that writes a transformer module
under `node_modules/.zephyr-metro/`.

`target` is optional:

- Inside a Zephyr bundle command, `--platform` wins. A `target` that differs is
  ignored with a warning naming both values, so a bundle never ships with the other
  platform's remotes; remove `target` to silence it.
- Outside one, it configures Metro for that platform: Zephyr signs in, resolves the
  remotes, writes `assets/zephyr-manifest.json` and serves it at `manifestPath`
  from the dev server.

The bundle command hands its platform to `withZephyr` before it loads
`metro.config.js`. Node evaluates an object or promise export once per process, so
let only the bundle command load it, and run one bundle command per process: the
command fails when it finds a config `withZephyr` evaluated before it started or for
another platform. A function export is evaluated on every load.

Hosts that consume per-platform remote environments can use the `${target}` selector
placeholder, for example `"remote": "zephyr:remote.project.org@dev-${target}"` in
`zephyr:dependencies`. An iOS build resolves `dev-ios` and an Android build resolves
`dev-android`.

### Build Scripts

Add these scripts to your `package.json`:

```json
{
  "scripts": {
    "ios": "react-native run-ios",
    "android": "react-native run-android",
    "publish:ios": "react-native bundle-mf-remote --platform ios --dev false",
    "publish:android": "react-native bundle-mf-remote --platform android --dev false"
  }
}
```

## Features

- 📱 **Cross-platform React Native support** - iOS and Android
- 🚀 **Over-The-Air (OTA) updates** - Deploy updates without app store releases
- 🏗️ **Module Federation support** - Share code between micro-frontends
- ⚡ **Metro bundler integration** - Works seamlessly with Metro's fast refresh
- 🔧 **Zero-config setup** - Minimal configuration required
- 📊 **Build analytics and monitoring** - Track deployments and performance
- 🌐 **Global CDN distribution** - Fast asset delivery worldwide
- 🔄 **Hot Module Replacement** - Development workflow with fast refresh

## Over-The-Air (OTA) Updates

For detailed information about implementing OTA updates with the Metro plugin, see [OTA_SETUP.md](./OTA_SETUP.md).

Key OTA features:

- Automatic update checks
- Silent background updates
- Rollback capabilities
- Version management
- Platform-specific updates

## Environment Variables

With `withZephyr` in `metro.config.js`, Zephyr rewrites `process.env.ZE_PUBLIC_*` and `import.meta.env.ZE_PUBLIC_*` reads in your app sources (not `node_modules`). Inside `bundle-mf-host`/`bundle-mf-remote` (or with `target` set) they become runtime lookups that fall back to the build-time value; `bundle-mf-host`/`bundle-mf-remote` inject a Module Federation runtime plugin that loads the `zephyr-manifest.json` next to each resolved remote and applies its environment values before the remote's code runs; no setup is needed. With `zephyr-native-cache` registered, the last loaded values are kept for offline starts. Elsewhere (dev server, debug builds, plain `react-native bundle`), and when Zephyr cannot be configured (the error is logged), reads compile to their build-time values, since no environment can override them there.

### Runtime manifest

A shell app whose bundle ships inside the native binary can follow a Zephyr tag or environment instead of its build-time remotes. Set `runtimeManifest` to a selector in `zephyr:dependencies` syntax: `@label` for this app's own tag or environment, `app@label` for another app's, with `${target}` replaced by the build platform:

```js
withZephyr({ runtimeManifest: '@production-${target}' });
```

It can also live in `zephyr.config.*` next to `appName` and `remoteDependencies`. Write the selector in plain quotes, not a template literal, so JavaScript does not interpolate `${target}`. The `withZephyr` option wins when both set it:

```js
// zephyr.config.cjs
module.exports = {
  appName: 'mobile-shell',
  runtimeManifest: '@production-${target}',
};
```

`bundle-mf-host`/`bundle-mf-remote` resolve the label's alias URL (never a version URL). The label must exist, but it needs no version yet: the build that uploads its first version for the platform binds it and warns that the label has no version yet. The build fails when the label does not exist or points at a version of another platform. Tags and environments belong to an application, so create a new application before its label, either with the API (`POST /v2/organization/{organization}/project/{project}/application`) or with one build without `runtimeManifest`. At runtime, the app's first remote request applies the `zephyr-manifest.json` persisted by the previous launch (its remote overrides and `ZE_PUBLIC_*` values), then refreshes the stored copy in the background; changes made in the dashboard apply on the next launch or `ZephyrNativeCache.reloadApp()`. The first launch, and apps without `zephyr-native-cache` registered, keep the build-time remotes and values. Use separate iOS and Android labels.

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
import type { ZephyrMetroConfig } from 'zephyr-metro-plugin';

export default { embedRemotes: { exclude: ['analytics'] } } satisfies ZephyrMetroConfig;
```

```js
// zephyr.config.mjs
/** @type {import('zephyr-metro-plugin').ZephyrMetroConfig} */
export default { embedRemotes: true };
```

`true` embeds every remote the host declares; `{ exclude: [...] }` leaves the named remotes out (they behave as today). `false` or no value turns it off, and nothing changes.

**Remotes of remotes.** `depth` (default `1`) sets how many levels to embed: `1` embeds the remotes the host declares, `2` also embeds the remotes those remotes declare (read from their `mf-manifest.json`), and so on. A remote reached twice, shared by two remotes or in a cycle, is embedded once. `exclude` names remotes at any level. A remote below the first level that cannot be embedded is skipped with a build warning naming the remote that declares it, so a broken remote of a remote never fails the host's build. Each level adds its files to the app. On `@module-federation/runtime` older than 2.5, the last `errorLoadRemote` plugin decides the result, so with `depth` above 1 a remote that sets its own `errorLoadRemote` fallback loses it; use runtime 2.5 or newer.

```js
// zephyr.config.cjs: the Host and the remotes it loads
module.exports = { embedRemotes: { depth: 2 } };
```

- **Production host bundles only.** `bundle-mf-host` embeds the remotes unless it runs in development mode. `bundle-mf-remote` never does, so a `zephyr.config.*` that a host shares with its remotes is safe.
- **Same version as the build.** Each remote is downloaded as the build resolved it for the target platform (the `${target}` selector included): its `mf-manifest.json`, container, exposed modules, and shared bundles. The files are written next to `--bundle-output` (iOS: `--assets-dest` when set), where the Xcode and Gradle bundle steps package them. The build log lists each embedded remote and that directory. Each build replaces the files an earlier build left there, and Zephyr does not upload them with the host.
- **The build fails** with `ZE10039` naming the remote when a remote did not resolve or one of its files cannot be downloaded. Fix it, or add the remote to `exclude`.
- **Requires `zephyr-native-cache`.** The embedded files are app resources, and only `zephyr-native-cache`'s native module can read them. The build warns when `zephyr-native-cache` is not installed; at runtime, an app that does not call `ZephyrNativeCache.register()` logs `[zephyr-embed] <remote>: zephyr-native-cache is not registered…` and behaves as if the option were off.

At runtime the embedded copy is the last resort, decided per remote when its manifest loads:

1. **Network**: the latest released version, as today (bundles go through the `zephyr-native-cache` cache).
2. **Cached version**: when the manifest request fails, the last manifest the network served is reused if every bundle it lists is cached (`[zephyr-embed] <remote>: network unavailable; using the cached version`). A launch caches only the bundles it loads; the `zephyr-native-cache` update check (polling, on by default) downloads the rest. A version that is only partly cached is not used.
3. **Embedded copy**: otherwise every bundle of that remote comes from the app (`[zephyr-embed] <remote>: network unavailable; using the copy embedded in the app`), and `useCacheStatus` reports the status `embedded`. Versions never mix within a remote.

When a remote's manifest loads from the network but one of its bundles fails later, there is no embedded fallback. Remotes below `depth`, and split bundles a remote creates that its `mf-manifest.json` does not list (lazy imports inside a remote), are not embedded. An embedded remote is found by the URL its parent requests: after a remote override on the parent's environment changes that URL, the copy is still used when only one embedded remote has that name.

## Project Structure

Your React Native Metro project should follow this structure:

```
my-react-native-app/
├── android/
├── ios/
├── src/
│   ├── components/
│   ├── screens/
│   └── App.tsx
├── metro.config.js
├── package.json
└── index.js
```

## Requirements

- **React Native**: 0.70 or higher
- **Metro**: 0.80 or higher
- **Node.js**: 18 or higher
- **Zephyr Cloud account**: Sign up at [zephyr-cloud.io](https://zephyr-cloud.io)

The `bundle-mf-host` and `bundle-mf-remote` publication commands additionally
require React Native 0.79 or higher, Metro `>=0.82.1 <0.83.0`, and
`@module-federation/metro@^2.9.0`. The configuration-only `withZephyr` wrapper
does not require those command-integration minimums.

## Advanced Configuration

### Custom Manifest Path

`manifestPath` names the manifest file written under `assets/` and the dev-server
endpoint that serves it. Zephyr writes and serves it only when it configures Metro:
inside a `bundle-mf-*` command, or with `target` set outside one, as below.

```javascript
// metro.config.js
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const { withZephyr } = require('zephyr-metro-plugin');

const baseConfig = getDefaultConfig(__dirname);

module.exports = (async () => {
  const zephyrConfig = await withZephyr({
    name: 'MyApp',
    target: 'ios', // serve the manifest from the dev server too
    manifestPath: '/custom-manifest.json', // Custom manifest endpoint
  })(baseConfig);

  return mergeConfig(baseConfig, zephyrConfig);
})();
```

## Troubleshooting

### Missing Metro Federation Config

If you see `ERR_MISSING_METRO_FEDERATION_CONFIG`, ensure your Module Federation config is properly set up:

```javascript
// Set global config before bundling
global.__METRO_FEDERATION_CONFIG = mfConfig;
```

### Platform-Specific Issues

`withZephyr` takes the platform from the Zephyr bundle command, so pass it there:

```bash
# iOS
npx react-native bundle-mf-remote --platform ios

# Android
npx react-native bundle-mf-remote --platform android
```

If the command warns that `withZephyr({ target })` differs from `--platform`, it
bundled for `--platform`; remove `target` from `metro.config.js`.

### Asset Loading Issues

Ensure your Metro config is correctly set up:

```javascript
module.exports = (async () => {
  const zephyrConfig = await withZephyr({
    name: 'MyApp',
  })(baseConfig);

  return mergeConfig(baseConfig, zephyrConfig);
})();
```

## Examples

Check out our [examples directory](../../examples/) for complete working examples:

- [metro-react-native](../../examples/metro-react-native/) - Complete React Native setup with Zephyr

## API Reference

### `withZephyr(options)`

Main configuration wrapper for Metro config.

**Options (`ZephyrMetroOptions`):**

| Option                | Type                     | Description                                                                                                                |
| --------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `name`                | `string`                 | Application name (optional)                                                                                                |
| `target`              | `'ios' \| 'android'`     | Platform outside a `bundle-mf-*` command (optional; inside one `--platform` wins, see [Target platform](#target-platform)) |
| `remotes`             | `Record<string, string>` | Remote module configurations (optional)                                                                                    |
| `manifestPath`        | `string`                 | Custom manifest endpoint path (default: `/zephyr-manifest.json`)                                                           |
| `entryFiles`          | `string[]`               | Custom entry file patterns for runtime injection (optional)                                                                |
| `failOnManifestError` | `boolean`                | Throw error if manifest generation fails (default: `false`)                                                                |
| `runtimeManifest`     | `string`                 | Tag or environment whose manifest the app follows at runtime                                                               |

**Returns:** Async function that takes Metro `ConfigT` and returns enhanced config

**Example:**

```javascript
const enhancedConfig = await withZephyr({
  name: 'MyApp',
  remotes: {
    SharedUI: 'SharedUI@http://localhost:8081/remoteEntry.js',
  },
})(baseMetroConfig);
```

### `zephyrCommandWrapper(bundleFn, loadConfigFn, updateManifestFn)`

Advanced CLI-level integration wrapper for custom bundling commands.

**Parameters:**

- `bundleFn` (function): Original Metro bundle function
- `loadConfigFn` (function): Metro config loader function
- `updateManifestFn` (function): Manifest update function

**Returns:** Wrapped bundling function with Zephyr integration

## Native runtime compatibility

Opt in per app with `nativeRuntime` in `zephyr.config.cjs`. This mode requires
production Metro builds with Expo and the Zephyr React Native CLI adapter in the
shell and each remote. A shell may load multiple independent remotes. Nested
remotes are unsupported. Enable it only with a Zephyr backend that supports native
releases. Do not set `ZE_DISABLED`, `ZE_PUBLIC_*`, or `runtimeManifest`. Supply API
URLs through the build profile. Re.Pack builds do not support this mode.

### Prepare the shell

In the shell project, generate a record for each platform using the same installed
dependencies, native configuration, Expo SDK and build profile as the binary.

```js
// prepare.mjs
import { writeFileSync } from 'node:fs';
import { createNativeShellRecord } from 'zephyr-metro-plugin';
import federation from './federation.cjs';

const platform = process.argv[2];
const record = await createNativeShellRecord({
  projectRoot: process.cwd(),
  platform,
  shellApplicationUid: 'shell.project.org',
  shared: federation.shared,
  capabilities: ['scanner'],
});
writeFileSync(`native-${platform}.json`, JSON.stringify(record));
```

Run `node prepare.mjs ios` and `node prepare.mjs android`. Retain these files with
the build in trusted CI storage. Register each record with Zephyr alongside the
allowed remote application UIDs. The allowlist belongs to the registration and
is excluded from the fingerprint. Remote builders work independently of shells.
Each ID is `v1-` followed by a SHA-256 digest of the platform, schema version,
shell UID, Expo's platform-specific SHA-256 fingerprint, sorted native package
identities, exact shared versions, and declared capabilities. Records omit raw Expo
configuration and local paths. Declare capabilities such as entitlements explicitly
when module versions alone cannot tell whether a feature exists on device.

### Publish the remote

Provide every share, including React and React Native, as an eager singleton in
the shell with an exact `version`. Consume each as a singleton with `import: false`
and the exact `requiredVersion` in the remote. Run `withZephyr()` on the remote's
Metro config before passing the result to `withModuleFederation`. Use the default
`mf-manifest.json` and automatic public path.

```js
// remote/zephyr.config.cjs
module.exports = {
  nativeRuntime: {
    role: 'remote',
    capabilities: ['scanner'],
  },
};
```

Run `react-native bundle-mf-remote --platform ios --dev false` in authenticated CI
and repeat for Android. Each remote builds once per platform. The plugin checks
the executable hashes and records the native requirements in the manifest and
upload. Requirements include the Expo and React Native baseline, native packages
reached by Metro (including transitive imports), declared singleton shares, and
explicit capabilities. Installing an unused native package in the remote does
not make it a requirement. Declare capabilities for native calls or permissions
the graph cannot identify.

Capture the logged `requirementsDigest`, `manifestDigest`, `snapshotId` and
`versionOrigin` for each platform. The local Metro manifest lacks the upload
stamp. Uploading a version does not select it for an environment. Select the
same version for any registered shell providing its requirements.

### Embed the approved version

Install `zephyr-native-cache` in the shell. Use Metro's default
`shareStrategy: 'loaded-first'` in the shell's Module Federation options.
With `version-first`, Metro initializes every remote before the application
entry point can register the cache.

Use distinct container names for the shell and its remotes. Each remote alias
can match its own container name. Avoid reusing another remote's alias or
container name. Metro also rejects a later alias that prefixes an earlier
alias or container name. For example, declare `cart` before `cart_detail`.

Supply the matching environment and approved version for the current platform
from trusted build metadata.

```js
// shell/zephyr.config.cjs
module.exports = {
  appName: 'shell',
  project: 'project',
  org: 'org',
  dependencyUrlMode: 'version',
  embedRemotes: true,
  nativeRuntime: {
    role: 'shell',
    shellRecord: './native-${target}.json',
    capabilities: ['scanner'],
    selection: {
      origin: process.env.ENVIRONMENT_ORIGIN,
      environmentId: process.env.ENVIRONMENT_ID,
      remotes: {
        scanner: {
          applicationUid: 'scanner.project.org',
          manifestUrl: process.env.SCANNER_MANIFEST_URL,
          manifestDigest: process.env.SCANNER_MANIFEST_SHA256,
          requirementsDigest: process.env.SCANNER_REQUIREMENTS_SHA256,
        },
        checkout: {
          applicationUid: 'checkout.project.org',
          manifestUrl: process.env.CHECKOUT_MANIFEST_URL,
          manifestDigest: process.env.CHECKOUT_MANIFEST_SHA256,
          requirementsDigest: process.env.CHECKOUT_REQUIREMENTS_SHA256,
        },
      },
    },
  },
};
```

Pin exactly one version for each Module Federation remote key.
Use the HTTPS environment origin without a trailing slash and its lowercase
environment UUID. The selector polls
`/.well-known/zephyr/native/v1/{environmentId}/{platform}/{runtimeId}/{applicationUid}.json`
on that origin. The hosted worker looks up the active release in `ze_envs`.
Each environment, platform and fingerprint has one key with a map indexed by
remote application UID. Keep the
ordinary environment URL compatible with installations predating selection.

Each version URL must end in `/mf-manifest.json`. Run the native release build
with `bundle-mf-host`. It recomputes the shell ID, checks that the shell satisfies
every pinned remote's requirements, and verifies and embeds all pinned releases
without a Zephyr login or shell upload. Follow the
[cache startup instructions](../zephyr-native-cache/README.md) to register the
cache before remote loading. Confirm each remote by its exact key on that remote's
first healthy screen, for example `ZephyrNativeCache.confirmNativeRelease('checkout')`. Test the actual binary on devices before promoting it. A matching record
cannot establish that a native library initialized or permissions were granted.

## Contributing

We welcome contributions! Please read our [contributing guidelines](../../CONTRIBUTING.md) for more information.

## License

Licensed under the Apache-2.0 License. See [LICENSE](LICENSE) for more information.

## Support

- **Documentation**: [docs.zephyr-cloud.io](https://docs.zephyr-cloud.io)
- **Discord**: [Join our community](https://zephyr-cloud.io/discord)
- **GitHub Issues**: [Report bugs](https://github.com/ZephyrCloudIO/zephyr-packages/issues)
- **Twitter**: [@ZephyrCloudIO](https://x.com/ZephyrCloudIO)
