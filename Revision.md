# Revision

Changes to this fork and upstream syncs, newest first. One entry per change: the date and a short description of the scope.

Upstream syncs only take the latest upstream release. Their entries carry an exact `Upstream: getpaseo/paseo@<tag>` token. The `sync-upstream` skill (`.agents/skills/sync-upstream`) reads the newest one to cross-check the last sync point, so keep the format.

## 2026-12-03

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
