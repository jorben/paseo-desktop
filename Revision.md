# Revision

Changes to this fork and upstream syncs, newest first. One entry per change: the date and a short description of the scope.

Upstream syncs only take the latest upstream release. Their entries carry an exact `Upstream: getpaseo/paseo@<tag>` token. The `sync-upstream` skill (`.agents/skills/sync-upstream`) reads the newest one to cross-check the last sync point, so keep the format.

## 2026-12-04

- Sync upstream release. Upstream: getpaseo/paseo@v0.19.1 (a9a803be528e84971cfd31ea960f9bd9c1ee2c6d; from v0.13.0, 6 new commits). First release merge: the fork branched from upstream main at 12d28ddbc, so the reported previous tag is the newest stable tag that main contained.
  - Scope: direct `steer` and `interrupt` prompts keep queued messages queued, and agent messages and finish notifications default to `steer` (#11915, with its e2e update #11928). The rest is 0.19.0 and 0.19.1 release bookkeeping: package versions, lockfile, changelogs and F-Droid changelogs.
  - Conflicts were release bookkeeping only; took the tag's side hunk by hunk, so the removed `./pairing` export and relay and Hub scripts stay removed.
  - Stripped: none.
- `.gitignore`: ignore `.pi/`, the Pi agent harness's local state.
- Applied upstream getpaseo/paseo#11910 (8ebe37558): the Settings restart Playwright tests wait out the app's reconnect backoff (75 s instead of 30 s). `daemon-lifecycle.spec.ts` failed on this fork's CI the same way.
- CI: `server-tests-macos` (file observation) runs on `macos-26-intel` instead of `macos-latest`. Three runs in a row were cancelled because no arm64 macOS runner acquired the job. The job is renamed `server-tests (macos-26-intel, file observation)` and `scripts/ci-workflow.test.mjs` checks the new runner.

## 2026-12-03

- Fixed red CI after the removal commits. Tests still exercised removed paths:
  - `scripts/daemon-launch-contract.test.mjs` read the deleted `connection-offer.e2e.test.ts`; it now checks the supervisor launch in `terminal-worker-lifecycle.e2e.test.ts`.
  - Server e2e: dropped the Hub bootstrap test, the relay capability-retry test now asserts a relay host is never dialed, and the `daemon.update.request` test asserts the update is refused without restarting the daemon.
  - CLI `03-daemon`: `daemon pair` is asserted gone and the live IPC status reports no relay.
  - Desktop settings-memory e2e no longer visits the removed Devices section.
  - App Playwright: the host page offers no self-update, Add host offers no pairing link, the changelog fixture and "view all" link point to this fork, and onboarding skips from the step before Orchestration (the last step has no Skip setup).
  - CLI: the lazy `onboard` stub in `cli.ts` still promised pairing instructions, so root help differed from the hydrated command. It now matches.
  - Applied upstream getpaseo/paseo#11882 (b89eae1ef): `23-daemon-sigint-supervisor` crashes the provider during a turn after #11376, and plugin runtime changes run cli-tests.
- Desktop identity and update channels.
  - `appId` (macOS bundle ID, Windows app ID) changed from `sh.paseo.desktop` to `io.github.jorben.paseo`. The updater diagnostics read the matching `io.github.jorben.paseo.ShipIt` directory.
  - Update check and download already go through `electron-updater` to `jorben/paseo-desktop` releases. The Rosetta download fallback, the in-app changelog source and its "view all" link now point to this fork instead of paseo.sh and getpaseo/paseo.
- Closed upstream update paths and trimmed workflows.
  - Desktop: `electron-builder` publishes to and updates from `jorben/paseo-desktop`. The app's DMG download link and the CLI install hints point to this fork.
  - Daemon: self-update is refused and `daemonSelfUpdate` is not advertised, because it installs the upstream npm package.
  - Workflows: removed `deploy-relay`, `deploy-app`, `deploy-website`, `android-apk-release`, `docker`, `nix` and `nix-update-hash`. Dropped the Hub contract step from CI. `desktop-release` reads the app-specific password from `APPLE_APP_SPECIFIC_PASSWORD`, the same secret names as litemd.
  - Fixed CI checks the removal commit missed: `scripts/ci-workflow.test.mjs` still expected the relay e2e file and the Hub step, and the server_info e2e still expected `hubRelationship`.
- Removed remote device control. Base: getpaseo/paseo main at 12d28ddbc (v0.19.0 plus later main commits).
  - Daemon: deleted the relay runtime, relay transport, secure relay ingress, pairing offers and the daemon keypair. The relay stays off whatever the config or `PASEO_RELAY_ENABLED` says, and `relay.enabled: true` patches are rejected. Status reports no relay config, and pairing offers come back empty.
  - Daemon: removed the Tailscale listener toggle (`daemon.tailscale.set` fails, the `tailscale` feature is not advertised) and the `tailscale-funnel` and `cloudflared-tunnel` built-in plugins.
  - Daemon: Paseo Hub never connects. The Hub network implementation is deleted, the relationship controller is not constructed, and `hubRelationship` is not advertised.
  - Client SDK: deleted the relay E2EE transport. Relay URLs, `e2ee` configs and pairing-offer targets are refused before a socket opens.
  - App: removed the Devices settings section, Pair device tile and header action, QR scan and paste-pairing-link methods, pairing deep links, and the onboarding phone step. Saved relay connections are never dialed.
  - CLI: removed `paseo daemon pair`, `paseo pair`, `paseo hub`, and the onboarding relay prompt and flags.
  - Tests and e2e for the removed paths are deleted or rewritten to assert the removal. `guard.txt` now lists the removed surface.
- Added the `sync-upstream` skill (`.agents/skills/sync-upstream`). It only syncs the latest upstream release (GitHub "Latest", a stable `vX.Y.Z` tag). It analyzes the last synced release, new upstream commits, conflicts and hits on removed remote control surface, asks for confirmation, then merges, verifies and records the sync here. `guard.txt` holds commented candidates and must be filled from the removal commits before the first sync.
- AGENTS.md: documented the fork scope (remote device control removed for compliance) and the requirement to record changes and upstream syncs in this file.
