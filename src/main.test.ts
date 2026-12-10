import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, beforeEach, describe, mockHost, mountWorker, test } from "orca/testing";
import * as main from "./main.ts";
import type { PluginStatusSnapshot } from "./protocol.ts";

const tmpDirs: string[] = [];
let prevHooksEnv: string | undefined;

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oac-plugin-worker-"));
  tmpDirs.push(dir);
  return dir;
}

beforeEach(() => {
  prevHooksEnv = process.env.ORCA_PLUGIN_AUTO_COMPACT_HOOKS_PATH;
});

afterEach(() => {
  if (prevHooksEnv === undefined) {
    delete process.env.ORCA_PLUGIN_AUTO_COMPACT_HOOKS_PATH;
  } else {
    process.env.ORCA_PLUGIN_AUTO_COMPACT_HOOKS_PATH = prevHooksEnv;
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("worker main.ts", () => {
  test("activates with dryRun=true, does not touch hooks.json when autoManageHook=false, and handles RPCs & commands", async () => {
    const dir = makeTempDir();
    const hooksPath = path.join(dir, "hooks.json");
    const existingHooks = {
      "orca-status": {
        Stop: [{ type: "command", command: "keep-me", timeout: 10 }]
      }
    };
    fs.writeFileSync(hooksPath, JSON.stringify(existingHooks, null, 2), "utf8");
    process.env.ORCA_PLUGIN_AUTO_COMPACT_HOOKS_PATH = hooksPath;

    const stateDir = path.join(dir, "state");
    const host = mockHost({
      settings: {
        dryRun: true,
        autoManageHook: false,
        stateDir
      },
      storage: {
        lifetimeStats: {
          compactedCount: 4,
          dryRunCount: 9,
          lastCompactedAtMs: 1_700_000_000_000,
          lastCompactedModel: "gemini-4-neon-high",
          lastCompactedTokens: 175_000
        }
      }
    });

    const worker = await mountWorker(main, { host });
    try {
      // Hooks must not be modified on activate when autoManageHook=false
      const hooksAfterStart = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<
        string,
        unknown
      >;
      assert.deepEqual(hooksAfterStart, existingHooks);

      const status = (await worker.request("status")) as PluginStatusSnapshot;
      assert.equal(status.running, true);
      assert.equal(status.dryRun, true);
      assert.equal(status.autoManageHook, false);
      assert.equal(status.hookStatus.status, "not_installed");
      assert.equal(status.lifetimeStats.compactedCount, 4);
      assert.equal(status.paths.stateDir, stateDir);
      assert.equal(fs.existsSync(status.paths.socketPath), true);

      // Toggle dry-run -> live
      const toggled = (await worker.request("toggleDryRun")) as PluginStatusSnapshot;
      assert.equal(toggled.dryRun, false);
      assert.equal(host.data().settings.dryRun, false);
      assert.ok(worker.posts.some((p) => p.event === "status.changed"));

      // Install hook explicitly via RPC
      const afterInstall = (await worker.request("installHook")) as PluginStatusSnapshot;
      assert.equal(afterInstall.hookStatus.status, "installed");
      const hooksInstalled = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<
        string,
        unknown
      >;
      assert.deepEqual(hooksInstalled["orca-status"], existingHooks["orca-status"]);
      assert.ok(hooksInstalled["auto-compact"]);

      // Uninstall hook explicitly via command
      const cmdResult = await worker.command("auto-compact.uninstallHook");
      assert.match(String(cmdResult), /Removed auto-compact/);
      const hooksUninstalled = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<
        string,
        unknown
      >;
      assert.deepEqual(hooksUninstalled["orca-status"], existingHooks["orca-status"]);
      assert.equal(hooksUninstalled["auto-compact"], undefined);

      // Show status command returns readable text
      const openMsg = await worker.command("auto-compact.openPanel");
      assert.match(String(openMsg), /Auto Compact \(LIVE\)/);

      assert.deepEqual(worker.refusals, []);
    } finally {
      await worker.deactivate();
    }

    assert.equal(fs.existsSync(path.join(stateDir, "daemon.sock")), false);
  });

  test("autoManageHook=true installs hook on activate and uninstalls it on deactivate", async () => {
    const dir = makeTempDir();
    const hooksPath = path.join(dir, "hooks.json");
    fs.writeFileSync(hooksPath, JSON.stringify({ "orca-status": {} }), "utf8");
    process.env.ORCA_PLUGIN_AUTO_COMPACT_HOOKS_PATH = hooksPath;

    const host = mockHost({
      settings: {
        dryRun: true,
        autoManageHook: true,
        stateDir: path.join(dir, "state")
      }
    });

    const worker = await mountWorker(main, { host });
    const afterStart = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    assert.ok(afterStart["auto-compact"]);
    assert.ok(afterStart["orca-status"]);

    await worker.deactivate();

    const afterStop = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    assert.equal(afterStop["auto-compact"], undefined);
    assert.ok(afterStop["orca-status"]);
    assert.deepEqual(worker.refusals, []);
  });
});
