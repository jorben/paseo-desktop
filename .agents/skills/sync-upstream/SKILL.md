---
name: sync-upstream
description: Sync the latest upstream Paseo release (getpaseo/paseo) into this fork while keeping remote device control removed. Analyzes the last synced release, the new upstream commits and conflicts, lists the feature scope for the user to confirm, then merges and verifies. Use when the user says "sync upstream", "同步上游", "更新上游", "merge upstream", or "/sync-upstream".
user-invocable: true
---

# Sync upstream

This fork removes remote device control from upstream Paseo for compliance (see **Fork scope** in `AGENTS.md`). A sync brings in upstream changes and must never bring remote control back.

Files in this skill:

- `scripts/analyze.sh` — read-only analysis. It only adds the `upstream` remote and fetches it. `--verify` checks the guard list against `HEAD`.
- `guard.txt` — what the removal covers. The analysis and the verification both read it.

Talk to the user in their language. Do not modify the working tree, branches, or `Revision.md` before the user confirms in step 3.

## Target: the latest upstream release only

A sync always targets the upstream release GitHub marks **Latest**: a stable `vX.Y.Z` tag. `analyze.sh` resolves it with `gh api repos/getpaseo/paseo/releases/latest`, and falls back to the highest stable tag when `gh` is unavailable.

- Never sync upstream `main`, a beta or other prerelease tag, an older release, or a single commit. If the user asks for one of these, explain this rule and stop.
- If `HEAD` already contains the latest release, there is nothing to sync.
- Never sync to a release older than the last synced one. `analyze.sh` refuses that.

Upstream cuts each release on a `release/vX.Y.Z` branch from `main` plus cherry-picks, so release tags are not on upstream `main`. The last sync point is therefore the newest stable tag merged into `HEAD`, not `git merge-base HEAD upstream/main`. `analyze.sh` fetches upstream tags into `refs/upstream-tags/*` so they never collide with this fork's own tags.

## 1. Preflight

1. `git status --porcelain` must be empty. If not, stop and ask the user to commit or stash first.
2. You must be on `main` (the fork's mainline).
3. `guard.txt` must have active (uncommented) entries. If `scripts/analyze.sh --verify` exits 3, the guard list is empty: stop and tell the user to fill it from the removal commits before any sync. Without it nothing protects the removal.
4. Run `scripts/analyze.sh --verify` on the current `HEAD`. If it fails before the sync, the removal is already incomplete. Report it and ask whether to fix that first.

## 2. Analyze

```bash
.agents/skills/sync-upstream/scripts/analyze.sh > /tmp/paseo-sync-report.md 2>&1; echo "exit=$?"
```

Read the report. Override the remote with `UPSTREAM_REMOTE`, `UPSTREAM_URL`, `UPSTREAM_SLUG` only if upstream moves.

The report gives:

- **Sync point:** the latest release, the last synced release, and the version change. It cross-checks the newest `Upstream:` line in `Revision.md` and warns on a mismatch. When they disagree, trust the merged tag and tell the user.
- **New upstream commits:** commits in the latest release that `HEAD` lacks. Cherry-picks already present in `HEAD` are excluded by patch-id; cherry-picks whose conflict resolution changed the patch can still show up.
- **Merge simulation** and **guard hits:** the conflicts the merge will hit, and the new commits that touch removed remote control surface.

The fork first branched from upstream `main`, not from a release tag. Until it merges a release, the report shows an old tag as the last synced release and only a few new commits (release bookkeeping). Merge it anyway: that establishes the sync point.

## 3. Summarize and confirm

Turn the report into a summary for the user. Read commit subjects, and open individual commits (`git show --stat <sha>`) when a subject doesn't say enough. Include:

- **Sync point:** last synced release → latest release, with tag dates, the version change, and the number of new commits.
- **Feature scope:** upstream changes grouped by user-facing area (agents/providers, app UI, desktop, CLI, server, protocol, plugins, docs/release, and so on). One line per feature or fix with its PR number. Fold chores, lockfile bumps, and release bookkeeping into one line. The release's `CHANGELOG.md` entry is a good cross-check.
- **Remote control impact:** every guard hit, what it is, and how you will strip it. A guard hit includes upstream editing a removed file, adding a file in a removed area, or adding code that matches a `grep:` entry. Say so explicitly when there are none.
- **Conflicts:** the files the merge simulation reports, and how you plan to resolve each.
- **Risk notes:** protocol changes (`packages/protocol`), dependency or lockfile changes, migrations of persisted data, new native modules.

Then ask with `ask_user_question`:

- Sync to <latest tag> (Recommended)
- Cancel

Do not continue without an explicit yes.

## 4. Merge

```bash
git switch -c sync/upstream-<tag> main
git merge --no-ff --no-commit refs/upstream-tags/<tag>
```

Always merge the release tag. Never rebase the fork onto upstream, never squash, never cherry-pick a sync. Each of those loses the merged tag that step 2 uses as the sync point.

Resolve conflicts and strip remote control:

- **Release bookkeeping** (`version` fields in `package.json` files, `package-lock.json`, `CHANGELOG*.md`, F-Droid changelogs): take the release tag's side. The tag is the record of what upstream shipped.
- **Removed files** (`absent:` entries) that upstream modified or re-added: keep them deleted (`git rm <path>`).
- **New upstream files** inside a removed area: delete them.
- **`watch:` files** (partially edited by the removal): take upstream's change but keep the removal. Read every hunk.
- **New upstream code that references removed modules:** remove or adapt the reference. Never restore the removed module to make it compile.
- **New upstream remote control surface** that `guard.txt` doesn't cover yet (a new pairing entry point, relay setting, or "Devices" UI): strip it and add a guard entry for it.
- **Other conflicts:** merge both intents. Do not blanket-resolve with `-X ours` or `-X theirs`. If the right resolution is unclear, ask the user.

Commit the merge:

```bash
git commit -m "Merge upstream getpaseo/paseo <tag>"
```

## 5. Verify

Follow the repo rules in `AGENTS.md`. Never run the full test suite.

1. `.agents/skills/sync-upstream/scripts/analyze.sh --verify`. It must pass.
2. Search the merged changes for remote control that the guard list may miss: `git diff HEAD^1 HEAD` against keywords such as relay, pair, pairing, device, remote access, and QR. Look for any UI path that lets a second device connect to this daemon.
3. If `package-lock.json` changed: `npm ci`.
4. `npm run build:server` when server, protocol, client, or relay sources changed, so cross-package declarations are current.
5. `npm run typecheck`, `npm run lint`, and `npm run format:check`. Run `npm run format` if the check fails.
6. Run the specific test files you edited while resolving conflicts or stripping code: `npx vitest run <file> --bail=1`. Only those.

Fix failures in follow-up commits on the sync branch. Report anything you could not fix, with the output.

## 6. Record

1. Add an entry at the top of `Revision.md`, in the format that file describes:

   ```markdown
   ## <YYYY-MM-DD>

   - Sync upstream release. Upstream: getpaseo/paseo@<tag> (<full tag commit sha>; from <previous tag>, <N> new commits)
   - Scope: <the feature scope from step 3, condensed to a few lines>
   - Stripped: <the remote control changes removed in this sync, or "none">
   ```

   `analyze.sh` reads the `Upstream: getpaseo/paseo@<tag>` token. Keep it exact.

2. If you added guard entries, commit `guard.txt` with the record.
3. `git commit -m "docs(revision): record upstream sync <tag>"`

## 7. Finish

Report: the sync range, feature scope, what you stripped, verification results, and the branch name.

Then ask before each of these. Both are outward-facing or hard to undo:

- Fast-forwarding `main` to the sync branch (`git switch main && git merge --ff-only sync/upstream-<tag>`).
- Pushing to `origin`. Never force-push. Do not push `refs/upstream-tags/*`.
