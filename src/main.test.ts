import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, beforeEach, describe, mockHost, mountWorker, test } from "orca/testing";
import type { OrcaWorkerApi } from "orca/worker";
import * as main from "./main.ts";
import { AutoCompactWorkerController } from "./main.ts";
import { UI_LOCALE_STORAGE_KEY } from "./i18n.ts";
import type { PluginStatusSnapshot } from "./protocol.ts";

const tmpDirs: string[] = [];
let prevHooksEnv: string | undefined;
let prevLcAll: string | undefined;
let prevLcMessages: string | undefined;
let prevLang: string | undefined;

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oac-plugin-worker-"));
  tmpDirs.push(dir);
  return dir;
}

function restoreEnvVar(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

function assertStrictJsonValue(value: unknown, pathLabel = "root"): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return;
  }
  if (typeof value === "number") {
    assert.equal(Number.isFinite(value), true, `${pathLabel}: expected finite number`);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertStrictJsonValue(value[i], `${pathLabel}[${i}]`);
    }
    return;
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    assert.ok(
      proto === Object.prototype || proto === null,
      `${pathLabel}: expected plain object`
    );
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assert.notEqual(v, undefined, `${pathLabel}.${k}: must not have undefined property`);
      assertStrictJsonValue(v, `${pathLabel}.${k}`);
    }
    return;
  }
  assert.fail(`${pathLabel}: non-JSON value of type ${typeof value}`);
}

async function sendSocketEvent(socketPath: string, payload: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ path: socketPath });
    let buf = "";
    client.once("error", reject);
    client.once("connect", () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });
    client.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx !== -1) {
        const line = buf.slice(0, idx);
        client.destroy();
        resolve(JSON.parse(line));
      }
    });
  });
}

beforeEach(() => {
  prevHooksEnv = process.env.ORCA_PLUGIN_AUTO_COMPACT_HOOKS_PATH;
  prevLcAll = process.env.LC_ALL;
  prevLcMessages = process.env.LC_MESSAGES;
  prevLang = process.env.LANG;
  // Pin test env locale to English unless a specific test overrides it
  process.env.LC_ALL = "en_US.UTF-8";
});

afterEach(() => {
  restoreEnvVar("ORCA_PLUGIN_AUTO_COMPACT_HOOKS_PATH", prevHooksEnv);
  restoreEnvVar("LC_ALL", prevLcAll);
  restoreEnvVar("LC_MESSAGES", prevLcMessages);
  restoreEnvVar("LANG", prevLang);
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
      assert.equal(status.locale, "en");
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

  test("localizes status bar, commands, and synced uiLocale, and reacts to live language changes", async () => {
    const dir = makeTempDir();
    const hooksPath = path.join(dir, "hooks.json");
    fs.writeFileSync(hooksPath, JSON.stringify({}), "utf8");
    process.env.ORCA_PLUGIN_AUTO_COMPACT_HOOKS_PATH = hooksPath;
    process.env.LC_ALL = "ja_JP.UTF-8";

    const host = mockHost({
      settings: {
        dryRun: true,
        language: "auto",
        autoManageHook: false,
        stateDir: path.join(dir, "state")
      }
    });

    const worker = await mountWorker(main, { host });
    try {
      // Follows env ja_JP.UTF-8 when no uiLocale synced yet
      const initial = (await worker.request("status")) as PluginStatusSnapshot;
      assert.equal(initial.locale, "ja");
      assert.match(initial.hookStatus.reason, /エントリがありません/);

      const openJa = await worker.command("auto-compact.openPanel");
      assert.match(String(openJa), /ドライラン/);
      assert.match(String(openJa), /待機中=0/);

      // Panel syncs English uiLocale via status request -> switches active locale to en
      const afterUiSync = (await worker.request("status", {
        uiLocale: "en-US"
      })) as PluginStatusSnapshot;
      assert.equal(afterUiSync.locale, "en");
      assert.equal(host.data().storage[UI_LOCALE_STORAGE_KEY], "en-US");

      const toggleEn = await worker.command("auto-compact.toggleDryRun");
      assert.match(String(toggleEn), /switched to LIVE/);

      // Panel syncs Japanese uiLocale -> switches back to ja
      const backToJa = (await worker.request("refresh", {
        uiLocale: "ja"
      })) as PluginStatusSnapshot;
      assert.equal(backToJa.locale, "ja");
      const toggleJa = await worker.command("auto-compact.toggleDryRun");
      assert.match(String(toggleJa), /「ドライラン」に切り替えました/);

      assert.deepEqual(worker.refusals, []);
    } finally {
      await worker.deactivate();
    }
  });

  test("localizes statusBar.update and notifications.show and updates status bar on storage uiLocale and settings change", async () => {
    const dir = makeTempDir();
    const hooksPath = path.join(dir, "hooks.json");
    fs.writeFileSync(hooksPath, JSON.stringify({}), "utf8");
    process.env.ORCA_PLUGIN_AUTO_COMPACT_HOOKS_PATH = hooksPath;

    const statusBarCalls: Array<Record<string, unknown>> = [];
    const notificationCalls: Array<Record<string, unknown>> = [];
    const postedEvents: Array<{ event: string; payload: unknown }> = [];
    const storageListeners: Array<(change: { key: string }) => void> = [];
    const settingsListeners: Array<(change: { key: string }) => void> = [];

    const currentSettings: Record<string, unknown> = {
      dryRun: false,
      language: "auto",
      autoManageHook: false,
      notifyOnCompact: true,
      stateDir: path.join(dir, "state")
    };
    const currentStorage: Record<string, unknown> = {};

    const fakeOrca: OrcaWorkerApi = {
      api: { major: 1, minor: 10 },
      grantedCapabilities: ["settings:own", "storage:own", "notifications:show"],
      log: () => {},
      commands: {
        register: () => ({ dispose: () => {} })
      },
      events: {
        on: () => ({ dispose: () => {} })
      },
      hooks: {
        on: () => ({ dispose: () => {} })
      },
      panels: {
        handle: () => ({ dispose: () => {} }),
        post: (event: string, payload?: unknown) => {
          postedEvents.push({ event, payload });
        }
      },
      storage: {
        get: async (key: string) => (currentStorage[key] ?? null) as never,
        set: async (key: string, value: unknown) => {
          currentStorage[key] = value;
        },
        delete: async (key: string) => {
          delete currentStorage[key];
        },
        keys: async () => Object.keys(currentStorage),
        onDidChange: (listener) => {
          storageListeners.push(listener);
          return { dispose: () => {} };
        }
      },
      settings: {
        get: async (key?: string) =>
          (key ? currentSettings[key] : { ...currentSettings }) as never,
        set: async (key: string, value: unknown) => {
          currentSettings[key] = value;
        },
        onDidChange: (listener) => {
          settingsListeners.push(listener);
          return { dispose: () => {} };
        }
      },
      secrets: {
        get: async () => null,
        set: async () => {},
        delete: async () => {}
      },
      host: {
        has: (method: string) => method === "statusBar.update",
        call: (async (method: string, params?: Record<string, unknown>) => {
          if (method === "settings.get") {
            return { settings: { ...currentSettings } };
          }
          if (method === "statusBar.update" && params) {
            statusBarCalls.push(params);
            return { ok: true };
          }
          if (method === "notifications.show" && params) {
            notificationCalls.push(params);
            return { delivered: true };
          }
          return {};
        }) as OrcaWorkerApi["host"]["call"]
      }
    };

    const controller = new AutoCompactWorkerController(fakeOrca);
    await controller.start();
    try {
      assert.ok(statusBarCalls.length >= 1);
      const initialStatusBar = statusBarCalls[statusBarCalls.length - 1]!;
      assert.equal(initialStatusBar.icon, "collapse");
      assert.match(String(initialStatusBar.text), /^Compact: LIVE \(No Hook\)$/);

      // Simulate panel syncing ja-JP to storage -> status bar updates immediately
      currentStorage[UI_LOCALE_STORAGE_KEY] = "ja-JP";
      for (const listener of storageListeners) {
        listener({ key: UI_LOCALE_STORAGE_KEY });
      }
      await new Promise((r) => setTimeout(r, 30));

      const jaStatusBar = statusBarCalls[statusBarCalls.length - 1]!;
      assert.match(String(jaStatusBar.text), /^自動圧縮: ライブ \(フック未設定\)$/);
      assert.match(String(jaStatusBar.tooltip), /稼働中: はい/);

      // Trigger desktop notification in Japanese
      (
        controller as unknown as {
          handleCompacted: (info: {
            conversationId: string;
            orcaSessionId: string | null;
            model: string;
            contextTokens: number;
            userTurns: number;
            ruleName: string;
          }) => void;
        }
      ).handleCompacted({
        conversationId: "conv-ja",
        orcaSessionId: null,
        model: "gemini-4-neon-high",
        contextTokens: 185_000,
        userTurns: 3,
        ruleName: "gemini-4-neon"
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(notificationCalls.length, 1);
      assert.equal(notificationCalls[0]!.title, "Auto Compact");
      assert.equal(
        notificationCalls[0]!.body,
        "gemini-4-neon-high を圧縮しました (185k トークン)"
      );

      // Live switch setting language="en" overrides uiLocale="ja-JP"
      currentSettings.language = "en";
      for (const listener of settingsListeners) {
        listener({ key: "language" });
      }
      await new Promise((r) => setTimeout(r, 30));

      const enStatusBar = statusBarCalls[statusBarCalls.length - 1]!;
      assert.match(String(enStatusBar.text), /^Compact: LIVE \(No Hook\)$/);
      assert.match(String(enStatusBar.tooltip), /Running: yes/);
      assert.ok(postedEvents.some((e) => e.event === "status.changed"));

      // Trigger desktop notification in English
      (
        controller as unknown as {
          handleCompacted: (info: {
            conversationId: string;
            orcaSessionId: string | null;
            model: string;
            contextTokens: number;
            userTurns: number;
            ruleName: string;
          }) => void;
        }
      ).handleCompacted({
        conversationId: "conv-en",
        orcaSessionId: null,
        model: "gemini-4-neon-high",
        contextTokens: 185_000,
        userTurns: 3,
        ruleName: "gemini-4-neon"
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(notificationCalls.length, 2);
      assert.equal(notificationCalls[1]!.body, "Compacted gemini-4-neon-high (185k tokens)");
    } finally {
      await controller.stop();
    }
  });

  test("status and refresh always return strict JsonValue with no undefined properties even after skipped events and with omitted/null input", async () => {
    const dir = makeTempDir();
    const hooksPath = path.join(dir, "hooks.json");
    fs.writeFileSync(hooksPath, JSON.stringify({}), "utf8");
    process.env.ORCA_PLUGIN_AUTO_COMPACT_HOOKS_PATH = hooksPath;

    const host = mockHost({
      settings: {
        dryRun: true,
        autoManageHook: false,
        stateDir: path.join(dir, "state")
      }
    });

    const worker = await mountWorker(main, { host });
    try {
      const initial = (await worker.request("status")) as PluginStatusSnapshot;
      assertStrictJsonValue(initial, "status(undefined)");

      // Send a stop event for a missing transcript & not_fully_idle, which previously
      // left model/contextTokens/ruleName/detail as own keys with `undefined` values in memory.
      await sendSocketEvent(initial.paths.socketPath, {
        event: "stop",
        conversationId: "conv-missing",
        transcriptPath: path.join(dir, "does-not-exist.jsonl"),
        fullyIdle: false
      });

      const statusUndefined = (await worker.request("status", undefined)) as PluginStatusSnapshot;
      assert.equal(statusUndefined.recentEvents.length, 1);
      assert.equal(
        Object.prototype.hasOwnProperty.call(statusUndefined.recentEvents[0], "detail"),
        false
      );
      assert.equal(
        Object.prototype.hasOwnProperty.call(statusUndefined.recentEvents[0], "model"),
        false
      );
      assertStrictJsonValue(statusUndefined, "status(after-skip,undefined)");

      const statusNull = (await worker.request(
        "status",
        null as unknown as undefined
      )) as PluginStatusSnapshot;
      assertStrictJsonValue(statusNull, "status(after-skip,null)");

      const refreshNull = (await worker.request(
        "refresh",
        null as unknown as undefined
      )) as PluginStatusSnapshot;
      assertStrictJsonValue(refreshNull, "refresh(after-skip,null)");

      for (const post of worker.posts) {
        if (post.event === "status.changed") {
          assertStrictJsonValue(post.payload, "post(status.changed)");
        }
      }
      assert.deepEqual(worker.refusals, []);
    } finally {
      await worker.deactivate();
    }
  });
});
