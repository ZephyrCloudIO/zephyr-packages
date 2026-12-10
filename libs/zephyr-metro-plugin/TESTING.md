# Testing Zephyr Metro Plugin

Step-by-step guide to test the plugin with a Host + Remote setup.

## Prerequisites

- Node.js 18+
- Xcode (iOS) or Android Studio (Android)
- Zephyr account: `npx zephyr login`

## 1. Build the Plugin

```bash
pnpm --filter zephyr-metro-plugin build
```

## 2. Create Host App

```bash
npx @react-native-community/cli init MetroHost
cd MetroHost
```

Install dependencies:

```bash
npm install zephyr-metro-plugin @module-federation/runtime
# Or link local plugin:
npm install file:../path/to/zephyr-packages/libs/zephyr-metro-plugin
```

Update `metro.config.js`:

```javascript
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const { withZephyr } = require('zephyr-metro-plugin');

const baseConfig = getDefaultConfig(__dirname);

module.exports = (async () => {
  const zephyrConfig = await withZephyr({
    name: 'MetroHost',
    // This guide checks Zephyr on the dev server, which is outside a bundle-mf-*
    // command; `target` opts in there. Use the platform you run.
    target: 'ios',
    remotes: {
      MetroRemote: 'MetroRemote@http://localhost:9001/remoteEntry.js',
    },
  })(baseConfig);

  return mergeConfig(baseConfig, zephyrConfig);
})();
```

## 3. Create Remote App

```bash
npx @react-native-community/cli init MetroRemote
cd MetroRemote
```

Install dependencies:

```bash
npm install zephyr-metro-plugin @module-federation/runtime
```

Update `metro.config.js`:

```javascript
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');
const { withZephyr } = require('zephyr-metro-plugin');

const baseConfig = getDefaultConfig(__dirname);

module.exports = (async () => {
  const zephyrConfig = await withZephyr({
    name: 'MetroRemote',
    target: 'ios', // dev-server opt-in, as in the Host
  })(baseConfig);

  return mergeConfig(baseConfig, zephyrConfig);
})();
```

## 4. Start Remote

```bash
cd MetroRemote
npx react-native start --port 9001
```

## 5. Start Host

```bash
cd MetroHost
npx react-native start
```

## 6. Verify Setup

Check manifest endpoint:

```bash
curl http://localhost:8081/zephyr-manifest.json
```

Should return JSON with remote dependencies.

Run on simulator:

```bash
npx react-native run-ios
```

## 7. Build a Release Bundle

```bash
npx react-native bundle \
  --platform ios \
  --dev false \
  --entry-file index.js \
  --bundle-output dist/ios/main.bundle \
  --assets-dest dist/ios
```

With `target` set, this writes `assets/zephyr-manifest.json`. It does not upload:
publishing runs through the `bundle-mf-host` / `bundle-mf-remote` commands with
Module Federation configured (see the README). Those commands take the platform
from `--platform`, so they need no `target`.

## Verify Zephyr Integration

| Check                                                     | Expected                      |
| --------------------------------------------------------- | ----------------------------- |
| Console shows `ZEPHYR` logs                               | Plugin initialized            |
| `http://localhost:8081/zephyr-manifest.json` returns JSON | Manifest endpoint works       |
| `assets/zephyr-manifest.json` exists after build          | Production manifest generated |

## Troubleshooting

```bash
# Clear Metro cache
npx react-native start --reset-cache

# Reset Zephyr state
rm -rf ~/.zephyr

# Re-login to Zephyr
npx zephyr login
```
