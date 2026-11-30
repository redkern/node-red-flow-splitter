# npm Release

This package publishes only from `.github/workflows/release.yml`; do not run `npm publish` from a workstation (`publishConfig.provenance` makes a local publish fail).

## One-time npmjs setup

The npm package and the GitHub repository must be public for npm provenance. In npmjs package settings, add a **GitHub Actions Trusted Publisher** with these exact values:

- GitHub owner: `redkern`
- Repository: `node-red-flow-splitter`
- Workflow filename: `release.yml`
- Environment: `npm`
- Allowed actions: allow direct `npm publish` and `npm stage publish`

A Trusted Publisher can only be added to a package that already exists. The first publish (1.0.0) is complete; the `NPM_BOOTSTRAP_TOKEN` secret has been removed. Revoke that bootstrap token in npmjs account settings. All future publishes use OIDC; never store a long-lived `NPM_TOKEN`.

If npm shows the Trusted Publisher as **Pending validation**, run the `release` workflow manually from `main` with `validate_trusted_publisher` enabled. This runs the CI matrix and stages `1.0.1-oidc-validation.0` through the configured OIDC publisher with the explicit `oidc-validation` tag required for prerelease versions; it does not publish that version to the public `latest` tag. After the run succeeds, reject the staged validation version in npmjs. Keep the GitHub `npm` environment for Trusted Publisher identity without a required reviewer, and protect `v*` tags so only release maintainers can create them. Private Vulnerability Reporting is enabled (see SECURITY.md).

## Release order

1. `@redkern/node-red-kit@1.1.0` is already on npm; the lockfile resolves that registry artifact.
2. Confirm `package.json`, `package-lock.json` and `CHANGELOG.md` carry the same stable version and the changelog entry is dated (`## 1.0.0 - YYYY-MM-DD`).
3. Push the reviewed commit to `main` and wait for CI: Node.js 22/24 x Node-RED 4.1.0/4.1.17/5.0.9, unit, integration, Playwright editor, bench budgets, requirement and pack gates.
4. Create and push the matching tag, for example `v1.0.0`. The release workflow runs the full matrix on the tagged commit before the release job, then runs the release checks, dependency audit and a smoke install of the packed tarball. It publishes that same tarball through OIDC with provenance and creates the GitHub release. Browser tests are required; migration tests are required where Node-RED supports the legacy plugin (4.1.10 and later).
5. Verify: `npm view @redkern/node-red-flow-splitter@1.0.0 dist.attestations`, then `npm audit signatures` in a project that installs it.

The workflow rejects prerelease versions, tag mismatches, a missing or undated changelog entry and a repository URL that does not match the GitHub repository.
