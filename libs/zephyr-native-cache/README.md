# Zephyr Native Cache

<div align="center">

[Zephyr Cloud](https://zephyr-cloud.io) | [Zephyr Docs](https://docs.zephyr-cloud.io) | [Discord](https://zephyr-cloud.io/discord) | [Twitter](https://x.com/ZephyrCloudIO) | [LinkedIn](https://www.linkedin.com/company/zephyr-cloud/)

<hr/>
<img src="https://cdn.prod.website-files.com/669061ee3adb95b628c3acda/66981c766e352fe1f57191e2_Opengraph-zephyr.png" alt="Zephyr Logo" />
</div>

A React Native native cache layer for Module Federation Metro bundles. It verifies bundle hashes, atomically activates complete manifest generations, retains known-good code for rollback, and supports background polling for updates.

## Installation

```bash
# npm
npm install zephyr-native-cache

# yarn
yarn add zephyr-native-cache

# pnpm
pnpm add zephyr-native-cache

# bun
bun add zephyr-native-cache
```

## Usage

Configure the Module Federation runtime plugin in your Metro MF setup:

```js
runtimePlugins: [require.resolve('zephyr-native-cache/runtime-plugin')];
```

Register the cache once at app startup before loading remotes:

```ts
import { ZephyrNativeCache } from 'zephyr-native-cache';

ZephyrNativeCache.register({
  maxCacheSizeBytes: 50 * 1024 * 1024,
  maxAgeMs: 3 * 24 * 60 * 60 * 1000,
  enablePolling: true,
  pollIntervalMs: 10 * 60 * 1000,
});
```

## Configuration

`ZephyrNativeCache.register(config)` accepts:

- `bundleDir`: custom storage directory for cached bundles
- `maxCacheSizeBytes`: max cache size before LRU eviction (default `20MB`)
- `maxAgeMs`: stale threshold for cache entries (default `7 days`)
- `minCacheSizeBytes`: minimum cache size to preserve during cleanup
- `enablePolling`: start automatic manifest polling (default `true`)
- `pollIntervalMs`: polling interval in ms (default `5 minutes`)
- `forceCacheInDev`: enable cache in development mode (production is always enabled)
- `validateBundle`: optional side-effect-free validator called for every staged artifact before activation (the default performs a syntax smoke check)

## Integrity And Activation

Production remote bundles fail closed. Every container, exposed module, and shared bundle must have a valid SHA-256 from its Module Federation manifest. Missing hashes, malformed hashes, download failures, and mismatches reject the load and never invoke the ordinary network loader.

Updates are downloaded into an isolated generation. The cache verifies and smoke-validates every artifact before atomically changing the active generation, and retains the prior verified generation for rollback. Cached source is read and hashed as one native operation before every execution. A rejected generation is quarantined until its manifest changes or the cache is cleared, preventing repeated activation loops.

The active generation also retains its verified Module Federation manifest. If a later manifest request fails offline, the runtime plugin re-extracts its executable graph and serves the cached manifest only when it still identifies that complete active generation.

The default native storage is Android no-backup storage or iOS Application Support with iCloud backup exclusion. Package logs do not include bundle URLs, manifest URLs, or cache paths.

## Runtime APIs

`ZephyrNativeCache` is the recommended app-facing API:

- `register(config?)`
- `getStatus()`
- `subscribe(listener)`
- `checkForUpdates(options?)`
- `startUpdatePolling(intervalMs?)`
- `stopUpdatePolling()`
- `clearCache()`
- `rollback(remoteNameOrManifestId)`
- `reloadApp()` — reloads the React Native JS context after an update is ready

`ZephyrNativeCache.register` returns a `BundleCacheLayer` instance:

- `loadBundle(bundleUrl)`
- `checkForUpdates()`
- `startPolling(intervalMs?)`
- `stopPolling()`
- `clearCache()`
- `rollback(remoteNameOrManifestId)`
- `getLoadedBundles()`

`checkForUpdates` also supports policy options:

- `checkForUpdates({ policy: 'downloadOnly' })`
- `checkForUpdates({ policy: 'downloadAndApply' })`

`downloadAndApply` reloads the React Native JS context after a complete generation is staged. The generation is activated only after its verified artifacts pass validation during loading. Avoid using this policy in flows that cannot tolerate an immediate reload, or persist any critical UI state before calling it.

`checkForUpdates()` preserves the existing `updated`, `checked`, and `applied` counters and also returns typed per-manifest and per-artifact `outcomes`. Failures distinguish timeout, network, HTTP, integrity, storage, evaluation, activation, and rollback states.

The package also exposes status helpers as named exports:

- `getCacheStatus()`
- `subscribeCacheStatus(listener)`

And package-level control helpers for existing integrations:

- `checkForUpdates(options?)`
- `startUpdatePolling(intervalMs?)`
- `stopUpdatePolling()`
- `clearCache()`
- `rollback(remoteNameOrManifestId)`

The raw React Native native module is intentionally not exported from the root API. Use `ZephyrNativeCache.reloadApp()` instead of calling native module methods directly.

It also exposes legacy globals for manual control:

- `globalThis.__MFE_CHECK_UPDATES__(options?)`
  - e.g. `globalThis.__MFE_CHECK_UPDATES__({ policy: 'downloadOnly' })`
  - default when omitted: `{ policy: 'downloadOnly' }`
- `globalThis.__MFE_START_UPDATE_POLLING__(intervalMs?)`
- `globalThis.__MFE_STOP_UPDATE_POLLING__()`

## Events

Use `CacheEvents` to observe cache lifecycle events:

- `bundle:load`
- `poll:start`
- `update:available`
- `update:downloaded`
- `poll:complete`

Example:

```ts
import { ZephyrNativeCache } from 'zephyr-native-cache';

const cache = ZephyrNativeCache.register();

cache.events.on('bundle:load', (event) => {
  console.log('[cache]', event.status, event.remoteName);
});

cache.events.on('poll:complete', (event) => {
  console.log('[cache] poll complete', event.updated, '/', event.checked);
});
```

## React Hook

For React Native UIs, use the built-in hook:

```ts
import { useCacheStatus } from 'zephyr-native-cache';

export function CacheStatusPanel() {
  const { status, latestUpdateEvent } = useCacheStatus();
  return null;
}
```

`useCacheStatus` exposes runtime state and raw update signals only. UI/notification behavior (toasts, banners, restart prompts, silent apply, etc.) is intentionally app-defined.

### Show An Update Prompt

Use `latestUpdateEvent` as a raw signal to display your own update banner, toast, or modal. The hook does not force any restart UX.

```tsx
import { Button, Text, View } from 'react-native';
import ZephyrNativeCache, { useCacheStatus } from 'zephyr-native-cache';

export function UpdateBanner() {
  const { latestUpdateEvent } = useCacheStatus();

  if (!latestUpdateEvent) return null;

  return (
    <View>
      <Text>Update ready for {latestUpdateEvent.remoteName}</Text>
      <Button title="Reload" onPress={() => ZephyrNativeCache.reloadApp()} />
    </View>
  );
}
```

### Build Cache Controls

Use the facade for manual update checks and cache invalidation. These calls are safe to wire into dev tools, settings screens, or internal diagnostics.

```tsx
import { Button, View } from 'react-native';
import ZephyrNativeCache, { useCacheStatus } from 'zephyr-native-cache';

export function CacheControls() {
  const { status } = useCacheStatus();

  return (
    <View>
      <Button
        title={status.isPolling ? 'Checking...' : 'Check for updates'}
        disabled={status.isPolling}
        onPress={() => {
          ZephyrNativeCache.checkForUpdates({ policy: 'downloadOnly' }).catch((error) =>
            console.warn('[cache] Failed to check for updates', error)
          );
        }}
      />
      <Button
        title="Clear cache"
        onPress={() => {
          ZephyrNativeCache.clearCache().catch((error) => {
            console.warn('[cache] Failed to clear cache', error);
          });
        }}
      />
    </View>
  );
}
```

### Render Polling Telemetry

The status snapshot contains enough state to show polling progress, last-check results, and pending remotes.

```tsx
import { Text, View } from 'react-native';
import { useCacheStatus } from 'zephyr-native-cache';

export function CacheDiagnostics() {
  const { status } = useCacheStatus();
  const pending = status.pendingUpdates.join(', ') || 'none';

  return (
    <View>
      <Text>Polling: {status.pollingEnabled ? 'enabled' : 'disabled'}</Text>
      <Text>Checking now: {status.isPolling ? 'yes' : 'no'}</Text>
      <Text>Poll interval: {Math.round(status.pollIntervalMs / 1000)}s</Text>
      <Text>Pending updates: {pending}</Text>
      {status.lastPollResult && (
        <Text>
          Last check: {status.lastPollResult.checked} checked, {status.lastPollResult.updated}{' '}
          updated
        </Text>
      )}
    </View>
  );
}
```

### Label Remote Bundle Sources

You can map `status.remotes` into source badges so operators can see whether each remote came from disk cache or network. This mirrors the pattern used in the native cache test host app.

```tsx
import { Text } from 'react-native';
import { useCacheStatus, type CacheStatusRemoteEntry } from 'zephyr-native-cache';

const SOURCE_LABELS: Record<string, string> = {
  'cache-hit': 'from cache',
  downloaded: 'from network',
  skipped: 'from network',
  pending: 'loading...',
};

function findEntry(
  remotes: Record<string, CacheStatusRemoteEntry>,
  name: string
): CacheStatusRemoteEntry | undefined {
  return (
    remotes[name] ??
    Object.values(remotes).find(
      (entry) => entry.remoteName.endsWith('/' + name) || entry.remoteName === name
    )
  );
}

export function RemoteSourceBadge({ name }: { name: string }) {
  const { status } = useCacheStatus();
  const entry = findEntry(status.remotes, name);
  const label = entry ? (SOURCE_LABELS[entry.status] ?? entry.status) : 'not loaded';

  return (
    <Text>
      {name}: {label}
    </Text>
  );
}
```

### Show The Running Zephyr Version

Each `status.remotes` entry carries `version`, a Zephyr version that serves exactly the bytes that are running (from the cache too, so it stays correct offline and after a new publish until the app reloads):

```ts
{ snapshotId: 'alice-5746.host.my-repo.my-org', versionUrl: 'alice-5746-host-…-ze.zephyrcloud.app', publishedAt: 1794231019806 }
```

When the cache downloads a bundle, it asks the bundle's host for `/__get_version_info__` and downloads from the returned immutable `version_url`, verified against the manifest hash, so the recorded version always matches the file. `version` is `undefined` when the host isn't a Zephyr deployment (such as a local dev server), the lookup fails, or the version moved on between reading the manifest and downloading (the bundle then comes from its original URL). On a cold load the lookup is cut off after 1.5 seconds so it can't stall first launch.

A publish that leaves a bundle's bytes unchanged doesn't download it again. Instead, each update check (`checkForUpdates()` or polling) asks for the environment's current version and reads that version's own `mf-manifest.json`. Cached bundles whose hash it lists are relabeled with the new version, and their `status.remotes` entries update right away, since the running bytes are the same. Until that check runs, an unchanged bundle reports the version it was last labeled with.

For a fuller reference, see the [`zephyr-native-cache-test` host app](https://github.com/ZephyrCloudIO/zephyr-native-cache-test/tree/main/apps/host), which combines these patterns into a dev tools panel and source overlay.

## Requirements

- React `>=19.0.0`
- React Native `>=0.79.0`

## License

Licensed under the Apache-2.0 License. See [LICENSE](LICENSE) for more information.
