#!/usr/bin/env npx tsx

/**
 * Phase 2: Daemon Command Tests
 *
 * Tests daemon commands with an isolated PASEO_HOME.
 *
 * Tests:
 * - daemon --help shows subcommands
 * - daemon pair is removed (Fork: remote device control is removed)
 * - daemon status reports stopped when daemon not running
 * - daemon status --json outputs valid JSON
 * - daemon stop handles daemon not running gracefully
 * - daemon restart refuses to start a stopped daemon
 * - daemon status reaches a live daemon over local IPC and reports no relay
 */

import assert from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import YAML from "yaml";
import { runLocalPaseo } from "./helpers/local-cli.ts";

console.log("=== Daemon Commands ===\n");

// Keep restart off default 6767 to avoid collisions with any existing daemon.
const port = 10000 + Math.floor(Math.random() * 50000);
const paseoHome = await mkdtemp(join(tmpdir(), "paseo-test-home-"));
const require = createRequire(import.meta.url);

function daemonCommand(args: string[]) {
  return runLocalPaseo(["daemon", ...args], { PASEO_HOME: paseoHome });
}

async function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;

  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
  try {
    await exited;
  } finally {
    clearTimeout(forceKill);
  }
}

function resolveDaemonWorkerEntry(): string {
  let currentDir = dirname(require.resolve("@getpaseo/server"));

  while (true) {
    const packageJsonPath = join(currentDir, "package.json");
    if (existsSync(packageJsonPath)) {
      const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
      if (packageJson.name === "@getpaseo/server") {
        const candidates = [
          join(currentDir, "dist", "server", "server", "daemon-worker.js"),
          join(currentDir, "src", "server", "daemon-worker.ts"),
        ];
        const workerEntry = candidates.find(existsSync);
        if (workerEntry) return workerEntry;
        throw new Error(`Daemon worker not found under ${currentDir}`);
      }
    }

    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) break;
    currentDir = parentDir;
  }

  throw new Error("Unable to resolve @getpaseo/server package root");
}

async function tailDaemonLog(): Promise<string> {
  try {
    const log = await readFile(join(paseoHome, "daemon.log"), "utf-8");
    return log.split("\n").slice(-30).join("\n");
  } catch {
    return "<daemon log unavailable>";
  }
}

async function retryWhileWorkerRuns<T>(
  worker: ChildProcess,
  probe: () => Promise<T>,
  accepts: (result: T) => boolean,
  failureDetails: (result: T) => string | Promise<string>,
): Promise<T> {
  const deadline = Date.now() + 120_000;
  let result = await probe();

  while (!accepts(result)) {
    assert(
      worker.exitCode === null && worker.signalCode === null,
      "IPC daemon exited before the probe completed",
    );
    assert(Date.now() < deadline, await failureDetails(result));
    await new Promise((resolve) => setTimeout(resolve, 100));
    result = await probe();
  }

  return result;
}

try {
  // Test 1: daemon --help shows subcommands
  {
    console.log("Test 1: daemon --help shows subcommands");
    const result = await runLocalPaseo(["daemon", "--help"]);
    assert.strictEqual(result.exitCode, 0, "daemon --help should exit 0");
    assert(result.stdout.includes("start"), "help should mention start");
    assert(result.stdout.includes("status"), "help should mention status");
    assert(result.stdout.includes("stop"), "help should mention stop");
    assert(result.stdout.includes("restart"), "help should mention restart");
    // Fork: remote device control is removed, so `daemon pair` is gone.
    assert(!/\bpair\b/.test(result.stdout), "help should not mention pair");
    console.log("✓ daemon --help shows subcommands\n");
  }

  // Test 2: daemon pair is removed
  {
    console.log("Test 2: daemon pair is not a command");
    const result = await daemonCommand(["pair"]);
    assert.notStrictEqual(result.exitCode, 0, "daemon pair should fail");
    assert.match(result.stderr, /unknown command 'pair'/);
    assert(!result.stdout.includes("#offer="), "output should not include a pairing offer");
    console.log("✓ daemon pair is not a command\n");
  }

  // Test 3: daemon status reports stopped when daemon not running
  {
    console.log("Test 3: daemon status reports stopped when not running");
    const result = await daemonCommand(["status"]);
    assert.strictEqual(result.exitCode, 0, "status should succeed when daemon is stopped");
    const output = result.stdout.toLowerCase();
    assert(output.includes("localdaemon"), "status table should include Local Daemon row");
    assert(output.includes("stopped"), "status should report stopped");
    console.log("✓ daemon status reports stopped when not running\n");
  }

  // Test 5: daemon status --json outputs valid JSON
  {
    console.log("Test 5: daemon status --json outputs JSON");
    const result = await daemonCommand(["status", "--json"]);
    assert.strictEqual(result.exitCode, 0, "--json status should succeed");
    const status = JSON.parse(result.stdout);
    assert.strictEqual(status.serverId, undefined, "stopped observation must not invent identity");
    assert.strictEqual(status.localDaemon, "stopped", "json status should report stopped");
    assert.strictEqual(status.home, paseoHome, "json status should reflect the isolated home");
    assert.strictEqual(
      status.hostname,
      null,
      "json status should include hostname when unavailable",
    );
    console.log("✓ daemon status --json outputs valid JSON\n");
  }

  {
    const result = await runLocalPaseo(["--host", "127.0.0.1:1", "daemon", "status", "--json"], {
      PASEO_HOME: paseoHome,
    });
    assert.strictEqual(result.exitCode, 1, "an explicit endpoint must not report local status");
    assert.match(result.stderr, /127.0.0.1:1/);
  }

  // Test 6: daemon stop handles daemon not running gracefully
  {
    console.log("Test 6: daemon stop handles daemon not running");
    const result = await daemonCommand(["stop"]);
    // Stop should succeed even if daemon is not running (idempotent).
    assert.strictEqual(result.exitCode, 0, "stop should succeed when daemon not running");
    const output = result.stdout + result.stderr;
    const mentionsNotRunning =
      output.toLowerCase().includes("not running") ||
      output.toLowerCase().includes("was not running");
    assert(mentionsNotRunning, "output should mention daemon was not running");
    console.log("✓ daemon stop succeeds gracefully when daemon not running\n");
  }

  {
    const result = await daemonCommand(["restart", "--json"]);
    assert.strictEqual(result.exitCode, 1, "restart must not start a stopped daemon");
    assert.match(result.stderr, /DAEMON_NOT_RUNNING/);
    const configured = await daemonCommand(["config", "set", "daemon.listen", `127.0.0.1:${port}`]);
    assert.strictEqual(configured.exitCode, 0, configured.stderr);
  }

  // Test 8: status reaches the running daemon over local IPC
  {
    console.log("Test 8: daemon status reaches a live daemon over local IPC");
    const listen =
      process.platform === "win32"
        ? `\\\\.\\pipe\\paseo-status-${process.pid}-${Date.now()}`
        : join(paseoHome, "status.sock");
    const configPath = join(paseoHome, "config.json");
    const config = JSON.parse(await readFile(configPath, "utf-8"));
    config.daemon = {
      ...config.daemon,
      listen,
      relay: { ...config.daemon?.relay, enabled: false },
    };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
    // A supervised daemon owns and heartbeats paseo.pid. Launch the worker
    // directly so this fixture naturally has a reachable daemon without a PID file.
    const workerEntry = resolveDaemonWorkerEntry();
    const workerArgs = workerEntry.endsWith(".ts")
      ? ["--import", "tsx", workerEntry]
      : [workerEntry];
    const worker = spawn(process.execPath, workerArgs, {
      cwd: join(import.meta.dirname, ".."),
      env: {
        ...process.env,
        PASEO_HOME: paseoHome,
        PASEO_LISTEN: listen,
        PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
        PASEO_DICTATION_ENABLED: "0",
        PASEO_VOICE_MODE_ENABLED: "0",
        CI: "true",
      },
      stdio: "ignore",
    });

    try {
      const status = await retryWhileWorkerRuns(
        worker,
        () => daemonCommand(["status", "--host", listen, "--json"]),
        (result) =>
          result.exitCode === 0 && JSON.parse(result.stdout).connectedDaemon === "reachable",
        async (result) =>
          [
            "IPC daemon did not become reachable",
            `status: ${result.stdout || result.stderr}`,
            `daemon log:\n${await tailDaemonLog()}`,
          ].join("\n"),
      );
      const payload = JSON.parse(status.stdout);
      assert.strictEqual(
        payload.localDaemon,
        undefined,
        "endpoint status must not invent local PID state",
      );
      // Fork: the relay is removed, so the live daemon reports no relay config.
      assert.strictEqual(payload.relay ?? null, null, "status should report no relay");

      const reloadConfig = JSON.parse(await readFile(configPath, "utf-8"));
      reloadConfig.daemon = {
        ...reloadConfig.daemon,
        listen: process.platform === "win32" ? `${listen}-changed` : `${listen}.changed`,
        browserTools: { enabled: true },
      };
      await writeFile(configPath, `${JSON.stringify(reloadConfig, null, 2)}\n`, "utf-8");
      const nestedReload = await daemonCommand(["reload", "--host", listen, "--json"]);
      assert.strictEqual(nestedReload.exitCode, 0, nestedReload.stderr);
      assert.deepStrictEqual(JSON.parse(nestedReload.stdout), {
        restartCommand: `paseo daemon restart --host ${JSON.stringify(listen)}`,
        appliedPaths: ["daemon.browserTools.enabled"],
        restartRequiredPaths: [],
        overrideControlledPaths: ["daemon.listen"],
      });

      reloadConfig.daemon.browserTools.enabled = false;
      await writeFile(configPath, `${JSON.stringify(reloadConfig, null, 2)}\n`, "utf-8");
      const aliasReload = await runLocalPaseo(["reload", "--host", listen, "--json"], {
        PASEO_HOME: paseoHome,
      });
      assert.strictEqual(aliasReload.exitCode, 0, aliasReload.stderr);
      assert.deepStrictEqual(JSON.parse(aliasReload.stdout), {
        restartCommand: `paseo daemon restart --host ${JSON.stringify(listen)}`,
        appliedPaths: ["daemon.browserTools.enabled"],
        restartRequiredPaths: [],
        overrideControlledPaths: [],
      });

      const yamlReload = await daemonCommand(["reload", "--host", listen, "--format", "yaml"]);
      assert.strictEqual(yamlReload.exitCode, 0, yamlReload.stderr);
      assert.deepStrictEqual(YAML.parse(yamlReload.stdout), {
        restartCommand: `paseo daemon restart --host ${JSON.stringify(listen)}`,
        appliedPaths: [],
        restartRequiredPaths: [],
        overrideControlledPaths: [],
      });

      const humanReload = await daemonCommand(["reload", "--host", listen]);
      assert.match(humanReload.stdout, /Configuration reloaded\./);
    } finally {
      await stopChildProcess(worker);
    }
    console.log("✓ daemon status reaches a live daemon over local IPC\n");
  }
} finally {
  // Best-effort daemon cleanup in case assertions fail before explicit stop.
  await daemonCommand(["stop", "--force"]);
  // Clean up temp directory
  await rm(paseoHome, { recursive: true, force: true });
}

console.log("=== All daemon tests passed ===");
