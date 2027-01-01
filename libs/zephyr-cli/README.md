# zephyr-cli

CLI tool for running build commands and automatically uploading assets to Zephyr.

## Installation

```bash
npm install zephyr-cli
# or
pnpm add zephyr-cli
# or
yarn add zephyr-cli
```

## AI Agent Skills (Optional)

The `zephyr-cli` Agent Skill teaches AI coding agents how to set up and debug this
package. It lives in the
[ZephyrCloudIO/skills](https://github.com/ZephyrCloudIO/skills)
repository, next to the shared `zephyr-core` and
`zephyr-module-federation` guides. Zephyr does not need it at runtime.

Add it to your project with the [`skills` CLI](https://github.com/vercel-labs/skills):

```sh
npx skills add ZephyrCloudIO/skills --skill zephyr-cli
```

## Usage

### Run Command (Default)

Run any build command and automatically upload the resulting assets:

```bash
ze-cli [options] <command>
```

#### Examples

```bash
# Run npm scripts
ze-cli pnpm build
ze-cli yarn build
ze-cli npm run build

# Run build tools directly
ze-cli tsc
ze-cli swc
ze-cli esbuild --bundle

# With environment variables
ze-cli NODE_ENV=production webpack

# Mark as SSR build
ze-cli --ssr pnpm build

# Attach Module Federation metadata. CLI options for run appear before the build command.
ze-cli --metadata ./dist/zephyr-publication.json pnpm build
```

### Deploy Command

Upload pre-built assets from a directory:

```bash
ze-cli deploy <directory> [options]
```

#### Examples

```bash
# Upload from ./dist directory
ze-cli deploy ./dist

# Upload with specific target
ze-cli deploy ./dist --target ios

# Publish a worker build (worker builds are published with ze-cli only)
ze-cli deploy ./dist --target worker

# Attach Module Federation metadata from a sidecar
ze-cli deploy ./dist --metadata ./dist/zephyr-publication.json

# Mark as SSR
ze-cli deploy ./dist --ssr

# Print the result as one JSON line on stdout, with logs on stderr
ze-cli deploy ./dist --format json
```

#### Oversized asset warnings

When an edge declines a file because it is too large, the CLI warns once for
that file on each affected edge and continues deploying. **An environment
can move to a version with a missing runtime file**, even in CI with
`ZE_FAIL_BUILD=true` or `ZE_CI_TOKEN`. Check the named target, reduce or
split the file, redeploy and verify that the app loads. For a skipped source
map, keep a local copy for debugging. Bundler integrations with an
`onDeployComplete` hook receive the same `skippedFiles` list as the CLI's
JSON result. This hook runs after deployment. Throwing from it cannot
prevent promotion or fail the build.

The warning shows the provider, file size and any limit or encoded size the
edge reports. An HTTP 413 on a file upload or signed PUT can omit the limit.
A 413 on a signing request, required snapshot or publication request remains
an error.

On Akamai, EdgeKV accepts up to 999,999 encoded bytes per value. Above
500,000 encoded bytes, the CLI routes eligible files to the primary edge's
configured Object Storage bucket (up to 5 GB after compression per PUT).
Without a bucket, the full EdgeKV capacity remains available. HTML, XHTML,
SVG, XML, `.gz` files, Zephyr manifests, snapshots and uploads to separate
Akamai environment edges stay in EdgeKV.

The upload summary counts successful writes to the primary edge, including
Object Storage PUTs. A skipped file stays eligible on other edges and its hash
isn't added to the affected edge's cache. If you have remote log access, look for
`snapshot:assets:upload:skipped` events with its `zeBuildId` and the
`skipped_too_large` outcome. Older edges that acknowledge a write before
storage rejects it cannot signal the skip to the CLI. Updated edges return
HTTP 413 for a size refusal to CLI versions through 1.11.0. These clients
fail the upload. Upgrade the CLI or reduce the file size.

#### JSON output

With `--format json`, a successful deploy prints
`{"applicationUid":"…","versionUrl":"https://…","targetUrls":["https://…"],"skippedFiles":[],"pendingApprovals":[],"pendingApprovalsUnreadable":0}`.
`versionUrl` is the immutable URL of this version and is `null` if Zephyr returned
none; `targetUrls` lists the tag and environment URLs that now serve it. Tools that
deploy on a user's behalf should read this line instead of parsing logs.

`skippedFiles` lists each size refusal with its `path`, `provider`, `target`
(`primary` or `environment`), `outcome` and `sizeBytes`. Named targets also
include `environment`. Check `limitBytes`, `storedSizeBytes` and `httpStatus`
when available. To flag missing runtime assets in CI after deployment, run
`jq -e 'all(.skippedFiles[]; .path | endswith(".map"))'` on
the success document.

`pendingApprovals` lists the environments whose permission profile requires approval:
each keeps its version until the deployment request has the approvals it needs, and the
deploy still succeeds with exit code 0. An entry is
`{"requestId":"…","environment":{"id":"…","name":"production"},"requiredApprovals":1,"url":"https://…","approvers":2}`,
with `viaTag` (`{"id","name"}`) when the environment follows a tag the upload moved.
`url` is the environment page where the request is approved, or `null` when unknown;
`approvers` counts the Maintainers who can approve (never the requester; names and ids
are not listed), or is `null` when they could not be read. A listed request that does
not match the contract is counted in `pendingApprovalsUnreadable` instead. The text
output prints the same environments under `Deploy pending approval for <app>`, but not in
a GitHub Actions or GitLab CI log that may be public. The list is empty while approvals are off for the
organization, and with an older API.

The JSON document always has these details, also in a public repository: capture stdout
there (`result=$(ze-cli deploy ./dist --format json)`) and do not print it to the log.

When the deploy fails, `--format json` still prints exactly one JSON document on stdout,
the logs stay on stderr, and the exit code is 1:

```json
{
  "schemaVersion": "1.1.0",
  "ok": false,
  "error": { "code": "ZE20014", "reason": "ZE50001", "kind": "unreachable", "message": "…" }
}
```

`code` is the Zephyr error code. `reason` is the code of the root cause when a wrapper
error hides it, and is absent otherwise. `kind` is the category of the root cause:
`unreachable` (Zephyr cannot be reached, or failed on its side), `auth`, `forbidden`,
`config`, `build`, `deploy`, `browser` or `unknown`. `versionUrl` (added in schema
`1.1.0`) is the URL of the version Zephyr kept when a permission profile denied the
deploy (`ZE10038`), and is absent otherwise. The message has no colors and no
secrets. A successful result has no `ok` field, so use the exit code to tell a failure
from a success.

### Tag Command

Manage the pull request preview tag that follows the CI builds of one branch, for a
stable preview URL per pull request:

```bash
ze-cli tag ensure eph-pr-<number> --app <uid> --branch <branch> --ci true [--format json|text]
ze-cli tag delete eph-pr-<number> --app <uid> --branch <branch> --ci true --id <id> [--format json|text]
```

ze-cli 1.11.1 and earlier do not have the tag command. It also needs a Zephyr API
that supports CI preview tags (`/v2/application/<org>/<repo>/<app>/ci-preview-tags/<tag>`);
an API without them answers HTTP 404, and the command fails.

- The tag name is `eph-pr-<number>`, where `<number>` is the pull request number.
- `--app` is the application UID, `<app>.<repo>.<org>` in lowercase, for example
  `host.example-repo.example-org`.
- `--branch` is the exact source branch, sent as is.
- `--ci true` is required: the tag only follows CI builds.

Zephyr owns the rules: the tag is unlocked and follows exactly `branch is <branch>`
AND `isCI is true`. Zephyr checks them in the same request that creates or deletes
the tag.

`tag ensure` asks Zephyr for the tag. Zephyr creates it when it is missing, without a
version, so the next matching CI build moves it, and returns an existing tag with the
same rules unchanged. It refuses (HTTP 409) a tag with other rules, a lock or another
branch. With `--format json` it prints one line:

```json
{ "id": "3f7c1e2a-…", "name": "eph-pr-42", "url": "https://…", "created": true }
```

`url` is the tag's `https` origin, available before any build matches it. `created`
describes this request, not ownership. Save the returned ID with the PR lifecycle
before building. If the response was lost, repeat `ensure` with the same CI token,
application, PR tag and branch. An existing managed tag returns the same ID with
`created: false`. A conflict or a different ID than the saved one requires operator
review. Never delete a replacement tag by name.

`tag delete` sends the branch and the `--id` that `tag ensure` printed. Zephyr deletes
the tag only if it still has that id and those rules, in one step. It refuses (HTTP 409) a tag with another id, other rules, a lock, or environments that follow it, and
nothing is deleted. A tag that is already gone succeeds with
`{"id":"…","name":"eph-pr-42","deleted":false}`; a deleted tag prints `"deleted":true`.

Both authenticate only with `ZE_CI_TOKEN`, exchanged for an access token as in a CI
build, and fail if `ZE_SECRET_TOKEN` is also set. `ZE_API` overrides the Zephyr API
URL. Failures exit with code 1 and, with `--format json`, print the failure document
described for deploy.

```bash
ze-cli tag ensure eph-pr-42 --app host.example-repo.example-org \
  --branch feat/example --ci true --format json
```

### Doctor Command

Inspect a project or monorepo without installing dependencies, evaluating config
files, editing files, building, or deploying. By default it also makes no network
request and does not authenticate (see [Online checks](#online-checks) for `--online`):

```bash
ze-cli doctor [directory] --format text
ze-cli doctor [directory] --format json
```

The directory defaults to the current directory and must contain `package.json`.
Doctor statically checks:

- Supported bundler packages and config files.
- Zephyr and Module Federation plugin declaration, installation, config use, and
  plugin order.
- Declared, locked, and installed Zephyr, Module Federation, TypeScript,
  Rsbuild/Rspack, and other supported bundler versions.
- Rsbuild `output.assetPrefix`, explicit `source.entry`, exposes, object-form
  remotes, and `zephyr:dependencies` alias correspondence.
- Watch scripts: the bundler's watch mode (`rsbuild build --watch`) and scripts that
  call `ze-cli watch`, which ze-cli does not provide.
- `.mf/typesGenerate.log`, `node_modules/.federation` temporary artifacts,
  `@mf-types.zip`, and safe DTS diagnostic commands.

JSON uses schema version `1.0.0` (`1.1.0` with `--online`). Consumers should branch on `status`,
`exitCode`, and finding `code`; they must not match human-readable messages.
Evidence paths are project-relative. Doctor never reads `.env` or emits config
source, environment values, or file contents. Without `--online` it also emits no
authentication state. With `--online`, a token finding names the token source
(`ZE_SECRET_TOKEN` or `login`), never the token.
TypeScript report types, schema version, finding codes, and exit-code constants
are exported from `zephyr-cli/doctor/schema`.

#### Doctor exit codes

| Code | Meaning                                      |
| ---- | -------------------------------------------- |
| `0`  | Healthy; no warning or error findings        |
| `1`  | Valid project with warning or error findings |
| `2`  | Invalid project path or root `package.json`  |
| `3`  | Doctor could not complete the read-only scan |

#### Online checks

By default doctor makes no network request. Add `--online` to also check that Zephyr
works for this project:

```bash
ze-cli doctor [directory] --online [--timeout <milliseconds>] [--format json]
```

The checks send read-only requests, one at a time, and each has its own limit
(default `5000` ms, at most `60000`). A slow or silent server cannot hang doctor.
They do not log in, exchange tokens, or change stored state, and a rejected token is
never deleted.

| Check         | What it asks                                                            |
| ------------- | ----------------------------------------------------------------------- |
| `api`         | Does the API (`ZE_API`) answer?                                         |
| `gateway`     | Does the gateway (`ZE_API_GATE`) answer?                                |
| `token`       | Does the gateway accept your token (`ZE_SECRET_TOKEN` or stored login)? |
| `application` | Does Zephyr have a configuration for this application?                  |
| `edge`        | Does the edge URL in that configuration answer?                         |

A check is `passed`, `failed` or `skipped`. A check is skipped when an earlier check it
needs has failed; its `findingCode` points at the finding that explains why.
`ZE_CI_TOKEN` and `ZE_SERVER_TOKEN` are exchanged for an access token during a build.
Doctor does not exchange them, so it reports `ZD0708` (info) and does not check the
token. The application name comes from `package.json` and the git remote `origin`.
If a `zephyr.config` file exists, doctor does not run it and skips the application and
edge checks (`ZD0709`, info).

The report keeps the offline schema and adds an `online` object, plus `check`,
`target` (an origin, never a path or a token) and `nextAction` on online findings. Its
`schemaVersion` is `1.1.0`. A report made without `--online` is unchanged and keeps
`1.0.0`. `nextAction` has the same values as the MCP field: `none`,
`refresh_credentials`, `check_permissions`, `retry_later`, `correct_request`.

The exit codes above do not change. Online errors and warnings exit `1`. A missing
project (`2`) or a tool failure (`3`) still outranks them.

| Code     | Check            | Meaning                                                            |
| -------- | ---------------- | ------------------------------------------------------------------ |
| `ZD0701` | `api`            | API cannot be reached (network error or timeout)                   |
| `ZD0702` | `api`            | API answered with HTTP 5xx                                         |
| `ZD0703` | `gateway`        | Gateway cannot be reached (network error or timeout)               |
| `ZD0704` | `gateway`        | Gateway answered with HTTP 5xx                                     |
| `ZD0705` | `token`          | No token found                                                     |
| `ZD0706` | `token`          | Token rejected (HTTP 401)                                          |
| `ZD0707` | `token`          | Token not allowed (HTTP 403)                                       |
| `ZD0708` | `token`          | Token not checked (exchange token, or the gateway gave no verdict) |
| `ZD0709` | `application`    | Application name not found, so the application was not checked     |
| `ZD0710` | `application`    | No configuration for this application (HTTP 404)                   |
| `ZD0711` | `application`    | Token cannot read this application (HTTP 403)                      |
| `ZD0712` | `application`    | Configuration answer is not correct                                |
| `ZD0713` | `application`    | Configuration could not be loaded (network error, timeout, 5xx)    |
| `ZD0714` | `edge`           | Edge URL cannot be reached (network error or timeout)              |
| `ZD0715` | `edge`           | Edge URL answered with HTTP 5xx                                    |
| `ZD0716` | `api`, `gateway` | `ZE_API` or `ZE_API_GATE` is not a valid http or https URL         |

#### Stable finding codes

Every finding contains `code`, `severity`, `message`, structured `evidence`, and
`remediation`.

| Code     | Check                                                 |
| -------- | ----------------------------------------------------- |
| `ZD0001` | Project directory not found                           |
| `ZD0002` | Root `package.json` missing                           |
| `ZD0003` | Package manifest cannot be parsed                     |
| `ZD0004` | Read-only doctor scan failed                          |
| `ZD0101` | Supported bundler not detected                        |
| `ZD0102` | Rsbuild declared without an Rsbuild config            |
| `ZD0201` | Zephyr Rsbuild plugin not declared                    |
| `ZD0202` | Zephyr Rsbuild plugin not installed                   |
| `ZD0203` | `withZephyr()` missing from Rsbuild config            |
| `ZD0204` | Zephyr plugin appears before Module Federation        |
| `ZD0210` | Declared Module Federation plugin missing from config |
| `ZD0301` | Lockfile missing                                      |
| `ZD0302` | Relevant package not installed                        |
| `ZD0303` | Locked and installed package versions differ          |
| `ZD0304` | Lockfile version extraction unsupported               |
| `ZD0401` | Rsbuild `assetPrefix` missing                         |
| `ZD0402` | Rsbuild `assetPrefix` is not `"auto"`                 |
| `ZD0403` | Explicit Rsbuild `source.entry` missing               |
| `ZD0410` | Module Federation expose key invalid                  |
| `ZD0411` | Module Federation remotes are not object-form         |
| `ZD0412` | Remote aliases and `zephyr:dependencies` keys differ  |
| `ZD0501` | Script uses `ze-cli watch`, which does not exist      |
| `ZD0601` | Module Federation DTS diagnostic failure found        |

## Skip mode

Set `ZE_DISABLED=true` to build without Zephyr. `ze-cli run` runs your build command,
and `ze-cli deploy` does nothing. Neither contacts Zephyr, reads a token, or needs git
information. Both print:

```text
The bundle is built. The bundle is not deployed. Zephyr is disabled (ZE_DISABLED).
```

Only the exact value `true` turns it on. It never turns on by itself, and it is not the
same as the fail-open behavior after an outage, where Zephyr is still contacted.
`ze-cli deploy --format json` prints `{"skipped":true,"reason":"ZE_DISABLED"}`. A failed
build command still fails: skip mode never hides a build error. Set it next to
`ZE_FAIL_BUILD`, which makes a Zephyr failure fail the build.

These integrations read it: `zephyr-webpack-plugin`, `zephyr-rspack-plugin`,
`zephyr-rsbuild-plugin`, `zephyr-modernjs-plugin` (through the rspack plugin), `vite-plugin-zephyr`
(`withZephyr` and `withZephyrPartial`), and `ze-cli`. The plugins print the line after the
bundle is built without errors (Modern.js can print it once per environment). Other integrations do not read it yet. With
skip mode on, `vite-plugin-zephyr` does not add the Zephyr runtime plugin to Module
Federation or rewrite `ZE_PUBLIC_*` reads, so remotes keep the URLs in your config. If
the wrapped build already runs a Zephyr plugin, both print the line.

## Options

- `--ssr` - Mark this snapshot as server-side rendered
- `--target, -t <target>` - Build target: `web`, `ios`, `android`, or `worker` (default: `web`)
- `--metadata <path>` - Optional JSON Module Federation metadata sidecar
- `--format <json|text>` - Doctor report format, or deploy and tag result format (default: `text`)
- `--app <uid>`, `--branch <branch>`, `--ci true`, `--id <id>` - Tag only: see [Tag Command](#tag-command)
- `--online` - Doctor only: also check the API, gateway, token, application configuration and edge URL
- `--timeout <milliseconds>` - Doctor `--online` only: limit for each check (default: `5000`)
- `--verbose, -v` - Enable verbose output
- `--help, -h` - Show help message

### Module Federation metadata sidecar

`run` and `deploy` accept an optional `--metadata <path>`, resolved from the current
directory. The file is JSON with any of `mfConfigs` (kept on the snapshot),
`federation` (kept in build statistics) and the legacy single `mfConfig`. The CLI
rejects a sidecar that cannot be read or parsed, has an unknown top-level field, or
names a container or entry twice.

```json
{
  "mfConfigs": [
    {
      "name": "host",
      "filename": "host/remoteEntry.js",
      "exposes": { "./App": "./src/App.tsx" }
    }
  ],
  "federation": [
    {
      "name": "host",
      "remote": "host/remoteEntry.js",
      "mf_manifest": "host/mf-manifest.json"
    }
  ]
}
```

A sidecar with one container in `mfConfigs` also gets the legacy `mfConfig` snapshot
field; multi-container sidecars do not choose an arbitrary first entry. For `run`,
place the options before the build command, because the build can create the sidecar.

## How It Works

### Run Command

1. **Parses the shell command** to detect the build tool and configuration files
2. **Detects configuration files** (e.g., `package.json`, `tsconfig.json`, etc.)
3. **Warns about dynamic configs** (e.g., JavaScript config files) and suggests alternatives
4. **Runs the command** with full stdio passthrough
5. **Infers the output directory** from the configuration. If it cannot, the command
   exits with code 1 (`ZE20024`) after the build, and you upload the output with
   `ze-cli deploy <dir>`
6. **Uploads assets** to Zephyr automatically

### Deploy Command

1. **Extracts assets** from the specified directory
2. **Uploads assets** to Zephyr's edge network

## Build Tool Detection

The CLI automatically detects configuration files for:

- **npm/yarn/pnpm**: Reads `package.json` for scripts
- **TypeScript (tsc)**: Reads `tsconfig.json` or the file specified with `-p` flag
- **Other tools**: Basic detection and suggestions

## Dynamic Configuration Warning

If your build tool uses a JavaScript configuration file (e.g., `webpack.config.js`, `rollup.config.js`), the CLI will warn you that the configuration is too dynamic to analyze and suggest:

- Using the Zephyr plugin for that bundler, such as `zephyr-webpack-plugin`,
  `rollup-plugin-zephyr`, or `vite-plugin-zephyr`
- Using `ze-cli deploy <dir>` after building

## Requirements

- Node.js 18+ or 20+
- Zephyr authentication: an interactive terminal opens a browser login; CI and
  other non-interactive shells need `ZE_CI_TOKEN`
- A git repository (for application identification)
- A `package.json` file (for application metadata)

## License

Apache-2.0
