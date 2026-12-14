---
summary: Defines Zephyr Git metadata requirements for local and CI builds.
read_when:
  - Changing Git remote parsing, CI metadata detection, or repository setup docs.
  - Adding or changing a `zephyr.config.*` field.
---

# Zephyr Git Usage

## Purpose

Define when Zephyr needs:

- a Git repository
- `origin` remote
- commit history

## Behavior Matrix

| Environment          | Git metadata | `origin` remote | Explicit identity | Result                                                |
| -------------------- | ------------ | --------------- | ----------------- | ----------------------------------------------------- |
| Local build (non-CI) | no           | no              | no                | Uses authenticated package/directory fallback         |
| Local build (non-CI) | yes          | no              | yes               | Uses Git history and configured app identity          |
| Local build (non-CI) | yes          | yes             | no                | Infers org/project from `origin`                      |
| CI build             | yes          | no              | yes               | Uses Git history and configured app identity          |
| CI build             | yes          | yes             | no                | Uses full Git metadata                                |
| CI build             | no           | no              | no                | Fails because stable identity metadata is unavailable |

## Recommended Setup

```sh
git init
git remote add origin git@github.com:ORG/REPO.git
git add .
git commit -m "Initial commit"
```

Use this for production reliability and CI compatibility.

## Explicit Application Identity

Add one Zephyr config file when application identity should not be inferred from the
Git remote. Supported names are `zephyr.config.ts`, `.mts`, `.cts`, `.js`, `.mjs`, and
`.cjs`.

```ts
import { defineConfig } from 'zephyr-agent';

export default defineConfig({
  org: 'my-org',
  project: 'my-project',
  appName: 'my-app',
  remoteDependencies: {
    remote: 'zephyr:remote.remote-project.remote-org@latest',
  },
  dependencyUrlMode: 'version',
  buildEnv: 'production-${target}',
});
```

The loader searches upward from the bundler's project context. The config is strict:
only `org`, `project`, `appName`, `remoteDependencies`, `dependencyUrlMode`,
`runtimeManifest`, `buildEnv`, and `embedRemotes` (Metro and Re.Pack only) are accepted,
and invalid or ambiguous config files fail before a deployment starts.

New Zephyr options are added to `zephyr.config.*` rather than to plugin `withZephyr(...)`
parameters. `defineConfig` types the fields every integration accepts. A file that sets
an integration's own field uses the type that integration exports instead, e.g.
`export default { embedRemotes: true } satisfies ZephyrMetroConfig` with
`ZephyrMetroConfig` from `zephyr-metro-plugin`.

Precedence is deterministic:

1. Config `org` and `project` override values inferred from `origin`.
2. Config `appName` overrides the nearest `package.json` name.
3. Config remote entries override same-named `package.json` `zephyr:dependencies`;
   package-only entries remain.
4. A non-empty `ZE_ENV` overrides config `buildEnv`.

`dependencyUrlMode` defaults to `selector`. Set it to `version` to resolve the same
tag, environment, workspace, or semver selector but embed immutable version URLs in the
final Module Federation configuration.

`buildEnv` is the config-file form of `ZE_ENV`: the Build Env of the upload, which a
tag's **Build Env** condition matches. It is not the name of an application
environment. `${target}` is replaced with the build target (`production-ios`,
`production-android`); no other placeholder is accepted. Write it in plain quotes, not
a template literal. A committed value applies to every upload, from any machine and
branch: give such tags an `isCI` or branch condition too, or set it only for CI builds
with `buildEnv: process.env.CI ? 'production-${target}' : undefined`.

Zephyr does not read identity overrides from environment variables (`ZE_ENV` overrides
only `buildEnv`) and never copies project config into `process.env`. The resolved
config belongs to the application context and remains fixed for all client/server
compilers and watch generations. Restart the bundler after changing it.

Azure DevOps SSH remotes are also supported:

```sh
git remote add origin git@ssh.dev.azure.com:v3/ORG/PROJECT/REPO
```

Zephyr also supports Azure DevOps SSH host aliases, legacy
`vs-ssh.visualstudio.com` SSH remotes, and `dev.azure.com` or
`*.visualstudio.com` HTTPS remotes.

Zephyr uses `ORG` as the organization and `REPO` as the project name.

## Local-Only Setup (No Commit Yet)

```sh
git init
git remote add origin git@github.com:ORG/REPO.git
```

Local build can still deploy, and Zephyr can infer org/project from `origin`.

## Notes

- In CI, stable branch and commit metadata is required; explicit identity replaces
  remote-origin inference, not deployment history.
- Without commits in local, Zephyr uses placeholder commit metadata (`no-git-commit`) but keeps local flow working.
- If no Git metadata is available at all, Zephyr falls back to global Git config, then token/user-based fallback metadata.
- The local user fallback requires authentication. In an interactive terminal Zephyr opens the normal browser-login flow and retries the user lookup once. Non-interactive builds must provide a valid token.
- Authentication (`ZE10018`), target access (`ZE10022`), and service availability (`ZE40035`) failures are not Git setup failures. Their diagnostics retain the failing operation and reason instead of reporting `ZE10016`.
- In CI with `ZE_CI_TOKEN`, Zephyr infers the build actor in the plugin. GitLab reads built-in `CI_JOB_TOKEN` JWT
  claims locally, then falls back to GitLab's `/job` API from the runner and GitLab's predefined `GITLAB_USER_EMAIL` for
  legacy/non-JWT job tokens. GitHub Actions reads `GITHUB_EVENT_PATH` commit/pusher emails, then falls back to GitHub
  noreply email from `GITHUB_ACTOR_ID` and `GITHUB_ACTOR`. Expo EAS Build uses the built commit's author/committer emails, falling back to the EAS username as a bot authorized by the CI token creator. No
  GitLab/GitHub CI YAML changes are required beyond setting `ZE_CI_TOKEN`. A GitLab job can also add an `id_tokens`
  entry named `ZE_CI_ID_TOKEN` with the audience `https://zephyr-cloud.io`. This is optional. It lets the server verify
  the actor with a token signed by GitLab. Legacy `ZE_SERVER_TOKEN` behavior is unchanged. See [CI Token Identity](./ci-token-identity.md) for
  the `id_tokens` block, access-token caching and cross-process locking details.

## Troubleshooting

If you see `Git repository not found`:

1. Confirm repository: `git rev-parse --is-inside-work-tree`
2. Confirm origin: `git remote -v`
3. For CI failures, confirm commit exists: `git rev-parse HEAD`
4. If CI still fails, ensure checkout step fetches commit history (not detached shallow state without commit metadata)

If the diagnostic reports `ZE10018`, complete normal browser login from an interactive terminal or provide the supported token for the environment. Do not print, export, or share files from `~/.zephyr`.

If the diagnostic reports `ZE10022`, verify the configured application target and request access from an organization administrator. Re-running Git setup will not change target authorization.
