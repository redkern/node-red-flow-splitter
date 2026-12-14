# Changelog

## 1.1.0 - 2026-12-14

- Added opt-in `ignorePositionChanges` to reduce layout-only diff noise while preserving the previous recorded node positions in `src/`. `flows.json` remains authoritative; building or reloading from `src/` may restore an outdated layout, and verification reports ignored position differences.
- Added opt-in `collapseMetadataDiff` to mark the generated manifest and audit log as `gitlab-generated` in `.gitattributes`, collapsing their contents in GitLab merge request diffs.

## 1.0.1 - 2026-12-11

- Removed the Ukrainian editor localization; unsupported editor locales use English.

## 1.0.0 - 2026-11-21

First release of the rewrite that replaces `@yroshcha/node-red-contrib-flow-splitter-extended` 1.3.2.

- Built and tested on `@redkern/node-red-kit` 1.1.0 (`^1.1.0`); package `exports` expose only the plugin entry point and `package.json`.

- Deterministic `src/` format 1.0.0, JSON only: `<slug>--<id8>` names independent of tab order, `tabs-order.json`, nodes sorted by ID, stable key order, code extraction with `{"$file": ...}` references, atomic writes.
- Deploys are split outside the `flows:started` handler; only units from the deploy diff (plus layout-only changes) are rendered and only changed files are written; bursts collapse to one running and one pending pass.
- Startup reads `src/` once and writes nothing when it matches; `flows.json` newer than the manifest triggers a pass.
- Single writer on shared volumes: atomic lock (temp file + hard link) with refresh; stale locks fail closed until operator-confirmed cleanup, and the next writer rescans before writing.
- Master/worker runtime roles: only `REDKERN_SPLITTER_ROLE=master` writes; Kubernetes Pod UID checks allow safe stale-lock recovery, while API/RBAC failures remain fail-closed.
- Manifest with per-file and state SHA-256; drift detection with `report` and `overwrite` policies.
- Append-only audit log with deploying user, rotation, and structured log mirror.
- Admin routes `status`, `verify`, `reload` with `redkern.splitter.*` permissions; reload through the public Admin API, off by default.
- CLI `redkern-flow-splitter build | verify | migrate | hash`.
- Sidebar tab with state, last pass, drift and lock owner (English, Ukrainian), styled after the redkern editor design; icon in `icons/`, styles in `resources/`.
- Verify displays an accessible blocking progress dialog while `src/` is scanned and compared with the running flows; repeated checks are ignored until the request finishes.
- Example flows in `examples/`: what gets split, and a periodic drift check through the verify route.
- Migration from 1.3.x with Git renames for extracted code.
- No `node-red` runtime dependency, no `flows-file-manager`, no synchronous file operations.
- Pre-release hardening (independent review, each with a regression test):
  - tab properties Node-RED's diff does not report (info, locked, label case) are written; full and reload deploys process every unit;
  - `src/` or a tab folder removed while running is recreated instead of failing every pass;
  - lock refresh only touches the modification time, release never removes a foreign lock, stale locks fail closed, and writes re-check the lock before they become visible;
  - no write is in flight when the lock is released; audit records leave the queue only once written;
  - a pass never overwrites a newer state recorded by another pod (`flowsAt` in the manifest); `verify` on a pod with older flows reports no false drift and `overwrite` restores only on the pod that wrote the manifest;
  - switching Node-RED projects waits for the running pass and releases the old lock;
  - a broken project config no longer stops later deploys; nodes without a unique string ID are audited and fail `verify`; `__proto__` keys and lone surrogates survive the roundtrip;
  - `reload` is bounded (409 `BUSY`), records the right audit type and forwards `adminAuth.tokenHeader`; `status` explains a disabled plugin; the comms channel carries only a change signal;
  - CLI: unreadable `flows.json` or missing `src/` exit 2, `migrate` stops after 120 s on a held lock;
  - a pass whose flows are older than the flow file on disk (another pod deployed later) is skipped and audited as `stale-pass-skipped`;
  - `verify` returns `ok: false` with `pendingWork` while a pass is still queued;
  - CI really tests Node-RED 4.1.0; release checks that the tag matches the version and runs all checks.
