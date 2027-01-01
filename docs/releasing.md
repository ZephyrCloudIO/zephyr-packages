---
summary: Defines stable releases managed by Release Please and pull request previews.
read_when:
  - Changing package versions, release workflows, or npm publishing.
---

# Release Automation

## Stable releases

Release Please is the only stable version, tag, and GitHub Release writer.
Conventional Commits merged to `main` update one rolling release PR:

- `fix` produces a patch release.
- `feat` produces a minor release.
- A breaking change produces a major release.

The release PR updates the root version, every package version, the three
`create-zephyr-apps` host plugin manifests, and `CHANGELOG.md`. Merging it
creates `vX.Y.Z` and the matching GitHub Release. The release event then starts
`publish_packages.yml`, which builds and publishes all packages with the npm
`latest` tag.

Normal PR CI builds every package under `libs` and runs Publint in strict mode.
Each publish job repeats the Publint check after its build and before changing
versions or publishing to npm.

The retired `pnpm bump-patch`, `pnpm bump-minor`, and `pnpm bump-major` flow
must not be recreated. Do not hand-create a stable tag or GitHub Release.
Manual canary and prerelease publication remain unchanged in
`publish_packages.yml`.

Release Please mints a Zephyr Workflow Automation GitHub App token from
`ZE_WORKFLOW_AUTOMATION_APP_ID` and
`ZE_WORKFLOW_AUTOMATION_PRIVATE_KEY`. The App needs contents, pull request, and
issue write access. The default `GITHUB_TOKEN` is not used because GitHub
suppresses follow-on workflow events created by it. Stable release PRs always
require human review.

Every CI job skips App-triggered, same-repository release PR events authored by
the Zephyr Workflow Automation App, targeting `main`, and using Release
Please's generated branch prefix. GitHub records the workflow run with skipped
jobs, but no runner starts: release PRs run no lint, formatting, typecheck,
package test, or preview deployment jobs. Required preview jobs keep their
normal check names so GitHub records the trusted skip instead of leaving those
contexts pending. Human review remains required.

The skip is intentionally job-level. Commit-message skip directives would also
suppress the `push` workflow after merge and prevent Release Please from
creating the stable tag and GitHub Release. A PR that misses any trusted
identity or branch condition runs the normal CI workflow. Human-triggered
events also run normal CI so maintainers cannot push arbitrary changes to a bot
PR and retain the exemption. Release Please force-rebuilds its branch from
current `main` on every App-triggered update, discarding any prior branch
changes. Bot-triggered reopen events still run normal CI.

## Pull request previews

Approving a pull request publishes every package under `libs` to
[pkg.pr.new](https://pkg.pr.new) through `publish_pr_preview.yml`. Use a preview
instead of a manual canary to test a change before it merges. Nothing is
published to npm.

A preview is published only when:

- The reviewer is a person with write access. Bot approvals are ignored.
- The approval is for the current head commit of an open pull request.
- That commit has no preview yet. Published commits are immutable.

A new push needs a new approval to get a new preview. The app comments on the
pull request with the install commands. Each URL is pinned to the approved
commit:

```sh
npm i https://pkg.pr.new/zephyr-rspack-plugin@<commit>
```

Packages have the version `0.0.0-preview-<commit>` and depend on each other
through pkg.pr.new URLs. pnpm 11 blocks URL dependencies of dependencies by
default, so a pnpm project that tests a preview needs this in
`pnpm-workspace.yaml`:

```yaml
blockExoticSubdeps: false
```

Remove the setting when you return to a published version.
`zephyr-modernjs-plugin` has a peer dependency on `zephyr-rspack-plugin`, so
install both from the same commit.

The [pkg.pr.new GitHub App](https://github.com/apps/pkg-pr-new) must be installed
on this repository. The workflow uses no secrets or npm credentials.
