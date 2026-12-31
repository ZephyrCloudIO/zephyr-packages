# Zephyr Agent (Internal)

<div align="center">

[Zephyr Cloud](https://zephyr-cloud.io) | [Zephyr Docs](https://docs.zephyr-cloud.io) | [Discord](https://zephyr-cloud.io/discord) | [Twitter](https://x.com/ZephyrCloudIO) | [LinkedIn](https://www.linkedin.com/company/zephyr-cloud/)

<hr/>
<img src="https://cdn.prod.website-files.com/669061ee3adb95b628c3acda/66981c766e352fe1f57191e2_Opengraph-zephyr.png" alt="Zephyr Logo" />
</div>

**Internal Package** - The main internal package that provides the Zephyr agent for bundler plugins. This package contains the core functionality for deployment, asset management, and communication with Zephyr Cloud.

> **Note**: This is an internal package used by other Zephyr plugins. It is not intended for direct use by end users.

## Overview

The Zephyr Agent is the core engine that powers all Zephyr bundler plugins. It provides:

- **Deployment Pipeline**: Handles the complete deployment workflow to Zephyr Cloud
- **Asset Management**: Optimizes and manages build assets for edge distribution
- **Authentication**: Manages secure communication with Zephyr Cloud services
- **Build Context**: Provides build-time context and metadata for plugins
- **Edge Communication**: Handles communication with Zephyr's edge network

## Architecture

The agent is structured into several key modules:

### Authentication (`lib/auth/`)

- Handles user authentication and authorization
- Manages API tokens and session management
- Provides WebSocket connections for real-time updates
- Reads `ZE_SECRET_TOKEN` directly without persisting the environment secret
- Exchanges `ZE_CI_TOKEN` once per CI identity using a persistent, inter-process locked access-token cache
- Keeps credential cleanup scoped so concurrent deployment and application records remain intact

See [CI Token Identity](../../docs/ci-token-identity.md) for token precedence,
identity attribution, persistence, and concurrency invariants.

### Build Context (`lib/build-context/`)

- Extracts build metadata and package information
- Provides Git integration and repository context
- Manages dependency resolution and parsing

### Deployment (`lib/deployment/`)

- Implements deployment strategies for different CDN providers
- Supports Cloudflare, Fastly, and Netlify deployment targets
- Handles asset uploads and build stats publication

### Edge Actions (`lib/edge-actions/`)

- Manages deployment operations on edge infrastructure
- Handles snapshot creation and environment enabling
- Coordinates asset uploads and build statistics

### HTTP Layer (`lib/http/`)

- Provides HTTP client functionality with retries
- Handles file uploads and API communication
- Manages request/response lifecycle

## Usage by Plugins

Public Zephyr plugins interact with the agent through well-defined APIs:

```typescript
import { ZephyrAgent } from 'zephyr-agent';

// Initialize the agent
const agent = new ZephyrAgent({
  buildContext: buildInfo,
  assets: assetMap,
});

// Deploy to Zephyr Cloud
await agent.deploy();
```

## Dependencies

The agent has minimal external dependencies:

- **Core Dependencies**: Node.js built-ins and essential utilities
- **Network**: HTTP client libraries for API communication
- **File System**: Asset management and build context extraction
- **Crypto**: Secure token management and validation

## Configuration

Bundler plugins can infer application identity from Git and `package.json`, or load a
strict project config from the bundler context:

```typescript
import { defineConfig } from 'zephyr-agent';

export default defineConfig({
  org: 'my-org',
  project: 'my-project',
  appName: 'my-app',
  remoteDependencies: {
    remote: 'zephyr:remote.remote-project.remote-org@latest',
  },
  dependencyUrlMode: 'version',
  runtimeManifest: '@production-${target}',
  buildEnv: 'production-${target}',
});
```

Name the file `zephyr.config.ts`, `.mts`, `.cts`, `.js`, `.mjs`, or `.cjs`. Only
`org`, `project`, `appName`, `remoteDependencies`, `dependencyUrlMode`,
`runtimeManifest`, `buildEnv`, and `embedRemotes` (typed and documented by the Metro and
Re.Pack plugins) are valid. `defineConfig` types the fields every integration accepts; a
file that sets an integration's own field uses that integration's type instead, for
example `satisfies ZephyrMetroConfig` from `zephyr-metro-plugin`.
Config identity wins over Git inference, `appName` wins over the package name, and
config remotes win by key over `package.json` `zephyr:dependencies`.
`dependencyUrlMode: 'version'` keeps tag, environment, and workspace selection while
embedding the resolved immutable version URLs in Module Federation configuration. The
default `selector` mode preserves mutable tag and environment URLs. Environment
variables do not override the identity or remotes in the file (only `ZE_ENV` overrides
`buildEnv`, below), and config loading never mutates `process.env`.
`runtimeManifest` is optional and accepted by every integration, but only the Metro and
Re.Pack plugins act on it: they bind the tag or environment's `zephyr-manifest.json` as
the native app's runtime manifest. A `withZephyr({ runtimeManifest })` option wins over
the config file. Selector validity is checked when the build resolves it.

`buildEnv` is the config-file form of `ZE_ENV`: the Build Env of the upload, which a
tag's **Build Env** condition matches. It is not the name of an application
environment. A tag whose condition is "Build Env is `production-ios`" picks up builds
whose Build Env is `production-ios`. `${target}` in the value is replaced with the build
target, so one file gives iOS builds the Build Env `production-ios` and Android builds
`production-android`. Use it when the bundle runs inside Xcode, Gradle, or EAS Build,
which do not pass your shell's variables on. A non-empty `ZE_ENV` wins over the config
value and is used as set (no placeholder), so CI can still pick the Build Env for a
single run. The build log names the source:
`Using build env: production-ios (from zephyr.config)` or `(from ZE_ENV)`. With neither
set, the build has no Build Env. Only the `${target}` placeholder is supported; any
other `${...}` fails config validation.

A committed `buildEnv` applies to every upload, from any machine and branch, so a local
Release build moves a tag whose only condition is that Build Env. Give the tag an
`isCI` or branch condition as well, or set it only for CI builds:
`buildEnv: process.env.CI ? 'production-${target}' : undefined` (`undefined` means no
Build Env).

The config is resolved once when a `ZephyrEngine` is created and is shared by every
compiler participating in that application build. Restart the bundler after changing
the file so an active `ApplicationContext` never changes identity between watch
generations.

### Build target placeholder

A remote selector may contain `${target}`, which is replaced with the build target
(`web`, `ios`, or `android`) when the dependency is resolved. One selector
then picks a per-target tag or environment, so a React Native host built for each
platform consumes that platform's remote without editing `package.json`:

```json
{
  "zephyr:dependencies": {
    "remote": "zephyr:remote.project.org@dev-${target}"
  }
}
```

An iOS build resolves `dev-ios` and an Android build resolves `dev-android`. Those tags
or environments must exist. In a JavaScript `zephyr.config.*` file, write the selector
in plain quotes, not a template literal, so JavaScript does not interpolate it.

### Environment switches

| Variable        | Effect                                                                                 |
| --------------- | -------------------------------------------------------------------------------------- |
| `ZE_FAIL_BUILD` | `true` makes a Zephyr failure fail the build. See below for the default.               |
| `ZE_DISABLED`   | `true` skips Zephyr. The bundle is built and is not deployed. Zephyr is not contacted. |

`ZE_FAIL_BUILD` applies on every path: a single or an array config (webpack, rspack,
rsbuild), a coordinated build, a missing build ID, an upload, and an unreachable Zephyr
during remote resolution. It does not apply to a webpack, Rspack or Rsbuild compilation
that has errors: Zephyr does not deploy it, and the bundler reports the errors and fails
the build. A remote that Zephyr answers about but cannot resolve (for
example a 404 because the remote is not published yet) is skipped even when the build
must fail, so a host can build before its remote. The `failBuild` option of `withZephyr`
in `zephyr-webpack-plugin` and `zephyr-rspack-plugin` overrides the variable; the other
integrations read the variable only.

When neither is set, a failure fails the build in CI with a nonempty `ZE_CI_TOKEN` and is
logged otherwise. A deploy that a permission profile denied (`ZE10038`) fails any CI run,
whatever credential it uses. Any `ZE_FAIL_BUILD` value other than `true`, an empty one
too, opts out.

When the upload outcome says the deploy was denied, the uploaded version is kept: the
`ZE10038` message prints its URL, and the error has it in `data.versionUrl`. A 403
`ENVIRONMENT_DENIED` refusal carries no version URL. `onDeployComplete` is not called for
a denied deploy, whether or not the build fails.

When the upload outcome lists environments whose permission profile requires approval
(`outcome.pending`), the upload succeeds and the build passes: the version is uploaded,
the other tags and environments move, and each listed environment keeps its version
until a profile Maintainer approves the deployment request. The build summary prints
`Deploy pending approval for <app>` with one line per environment, `pending approval`,
how many approvals it needs and the link to the environment page where the request is
approved, then how many Maintainers can approve each (a count; names and ids are never
printed). Without `outcome.pending` (an older API, or approvals off for the org) the
output is unchanged.

In GitHub Actions and GitLab CI, that block is printed only when the repository is private
or internal. When it is public, or its visibility cannot be read, strangers can read the
log, so the block is replaced by a notice that a deploy waits for approval, without names,
counts or links. The deployed URLs are still printed. Other CI systems do not report the
visibility and get the full block.

A build that gets none of the CI variables cannot tell that it runs in CI, and prints the
full block too. In a public repository, pass them through: `GITHUB_*` (Turborepo does by
default), or `GITLAB_CI` and `CI_PROJECT_VISIBILITY` (Turborepo does not). The same
applies to a `docker build`.

In GitHub Actions the same environments and links are also added to the run summary page
(`GITHUB_STEP_SUMMARY`), one section per upload, so nobody has to open the build log to
find where to approve. The run page of a public repository says only that a deploy waits
for approval, as the log does. The section is written when the upload finishes and does
not change after the decision.

### Error categories

`getZephyrErrorCategory(error)` reports what an error means, from the code of its root
cause:

| Category                     | Meaning                                                                                                                             | Next step                 |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `unreachable`                | Zephyr cannot be reached, failed on its side, or is limiting requests: network, DNS, timeout, HTTP 5xx, 408, 425 or 429 (`ZE50001`) | Retry later               |
| `auth`                       | Credentials are missing, invalid or expired                                                                                         | Refresh the credentials   |
| `forbidden`                  | Credentials are valid but the account lacks access                                                                                  | Change access             |
| `config`                     | The project or Zephyr configuration is wrong (other HTTP 4xx responses are `ZE40035`)                                               | Correct the configuration |
| `build`, `deploy`, `browser` | A failure in that stage                                                                                                             | See the message           |
| `unknown`                    | Not classified                                                                                                                      |                           |

`isZephyrUnreachableError(error)` is the shortcut for `unreachable`. A wrapper error such
as `ZE20014` keeps the code of its cause in `reason`, so an outage behind it is still
`unreachable`. Existing error codes do not change.

`ZE_DISABLED=true` is the supported way to build during an outage or without access to
Zephyr, such as a fork build. Every Zephyr integration (webpack, rspack, rsbuild, Modern.js,
Rspress, Vite and `withZephyrPartial`, Rollup, Rolldown, TanStack Start, Vinext, Parcel,
Astro, Nuxt, Metro, Re.Pack) and `ze-cli` make no request, ask for no token, and read no
git information. Each prints
`The bundle is built. The bundle is not deployed. Zephyr is disabled (ZE_DISABLED).`
Only the exact value `true` counts. It never turns on by itself. A new integration can use
`isZephyrDisabled()`, `logZephyrDisabled()` and `createZephyrDisabledBuildHooks()`.

### Git Repository Requirements

Git remains the richest source of version metadata. An explicit Zephyr config can
replace remote-origin identity inference while retaining Git author, branch, commit, and
tag metadata.

#### Git Information Handling

When Zephyr cannot find a Git repository with remote origin, it will:

1. **Automatic Package.json-Based Naming**:
   - Extract organization, project, and app names from your `package.json`
   - Use authenticated user's username as the organization for personal Zephyr org
   - Follow intelligent naming conventions based on package structure
   - No user prompts or environment variables required

2. **Enhanced Naming Logic**:
   - **Scoped packages** (`@scope/name`): project = scope, app = name
   - **With root package.json**:
     - If root is scoped (`@scope/name`): project = scope, app = current package name
     - Otherwise: project = root package name, app = current package name
   - **Fallback to directory name**: If no root package.json found, uses directory name as project
   - **Single package**: project = app = package name
   - **Organization**: Uses authenticated user's username (sanitized for URL safety)

#### Example Scenarios

```bash
# Recommended: Proper Git setup (required for CI)
git init
git remote add origin git@github.com:YOUR_ORG/YOUR_REPO.git
git add . && git commit -m "Initial commit"
npm run build  # Works perfectly with full Git context

# Local-only metadata mode (no commit yet)
git init
git remote add origin git@github.com:YOUR_ORG/YOUR_REPO.git
npm run build  # Works for local builds; CI still requires commit history

# Automatic fallback (works seamlessly)
# No git repository - uses package.json naming
npm run build  # Automatically determines naming from package.json

# Examples of automatic naming:
# package.json: { "name": "@my-company/my-app" }
# → org: "jwt-username", project: "my-company", app: "my-app"

# package.json: { "name": "my-project" } (no root package.json)
# → org: "jwt-username", project: "my-project", app: "my-project"

# package.json: { "name": "my-app" } (root package.json: { "name": "my-workspace" })
# → org: "jwt-username", project: "my-workspace", app: "my-app"

# package.json: { "name": "my-app" } (root package.json: { "name": "@company/monorepo" })
# → org: "jwt-username", project: "company", app: "my-app"

# package.json: { "name": "my-app" } (no root package.json found)
# → org: "jwt-username", project: "current-directory-name", app: "my-app"

# Special characters in username get sanitized:
# Username: "Néstor López" → org: "n-stor-l-pez"
```

#### Why Git is Required

Zephyr uses Git information to:

- Determine organization and project structure
- Track deployment versions and commits
- Enable collaboration features
- Provide proper deployment metadata

Without Git, Zephyr cannot guarantee proper functionality, especially for:

- Production deployments
- Team collaboration
- Version tracking
- Rollback capabilities

#### Package.json-Based Naming (Non-Git Environments)

When Git is not available (e.g., AI coding tools, quick prototypes), Zephyr automatically extracts naming information from your `package.json` structure:

**Automatic Organization Detection:**

- Uses the authenticated user's name from your authentication token
- Requires valid authentication to determine organization

**Project and App Naming Logic:**

1. **Scoped Package** (`@company/app-name`):
   - Project: `company` (scope without @)
   - App: `app-name`

2. **Monorepo Structure** (root `package.json` exists):
   - If root is scoped (`@company/monorepo`): Project = `company`, App = current package name
   - Otherwise: Project = root package name, App = current package name
   - If no root package.json found: Project = current directory name, App = current package name

3. **Single Package**:
   - Project: Package name
   - App: Package name

## Internal APIs

### Build Context API

```typescript
// Extract package.json information
const packageInfo = await readPackageJson(projectRoot);

// Get Git repository information
const gitInfo = await getGitInfo();

// Parse Zephyr dependencies
const deps = parseZephyrDependencies(packageJson);
```

### Deployment API

```typescript
// Upload assets to CDN
await uploadAssets(assets, uploadStrategy);

// Enable environment on edge
await enableSnapshotOnEdge(snapshotId);

// Upload build statistics
await uploadBuildStats(buildStats);
```

## Integration Points

The agent integrates with:

- **Bundler Plugins**: Receives build assets and metadata
- **Zephyr Cloud**: Deploys assets and manages deployments
- **CDN Providers**: Uploads assets to edge locations
- **Git Providers**: Extracts repository and commit information

## Development

For plugin developers working on Zephyr integrations:

```bash
# Build the agent
npm run build

# Run tests
npm run test

# Development mode
npm run dev
```

## Security

The agent implements several security measures:

- **Token Management**: Secure storage and rotation of API tokens
- **Encrypted Communication**: All API communication uses HTTPS/WSS
- **Input Validation**: Validates all build inputs and configurations
- **Access Control**: Role-based access to deployment operations

## Contributing

This is an internal package. Contributions should be made through the main Zephyr plugins repository. Please read our [contributing guidelines](../../CONTRIBUTING.md) for more information.

## License

Licensed under the Apache-2.0 License. See [LICENSE](LICENSE) for more information.
