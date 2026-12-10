import { assert, describe, mockHost, mount, test } from "orca/testing";
import * as panel from "./panel.tsx";
import type { PluginStatusSnapshot } from "./protocol.ts";

function makeSnapshot(overrides: Partial<PluginStatusSnapshot> = {}): PluginStatusSnapshot {
  return {
    running: true,
    dryRun: true,
    language: "auto",
    locale: "en",
    autoManageHook: false,
    notifyOnCompact: true,
    minUserTurns: 2,
    configError: null,
    daemonError: null,
    hookActionMessage: null,
    hookStatus: {
      status: "not_installed",
      hooksPath: "/tmp/hooks.json",
      currentCommand: null,
      expectedCommand: "/usr/bin/node /tmp/scripts/hook.mjs --socket /tmp/daemon.sock",
      reason: 'No "auto-compact" entry in /tmp/hooks.json'
    },
    paths: {
      stateDir: "/tmp/orca-plugin-auto-compact",
      socketPath: "/tmp/orca-plugin-auto-compact/daemon.sock",
      statePath: "/tmp/orca-plugin-auto-compact/state.json",
      eventsLogPath: "/tmp/orca-plugin-auto-compact/events.jsonl",
      orcaCliCommand: "orca"
    },
    stats: {
      startedAtMs: 1_700_000_000_000,
      stopsReceived: 3,
      turnStartsReceived: 2,
      compactedCount: 0,
      dryRunCount: 1,
      skippedCount: 1,
      canceledCount: 1,
      errorCount: 0
    },
    lifetimeStats: {
      compactedCount: 2,
      dryRunCount: 5,
      lastCompactedAtMs: 1_700_000_000_000,
      lastCompactedModel: "gemini-4-neon-high",
      lastCompactedTokens: 185_000
    },
    pending: [
      {
        conversationId: "conv-1",
        orcaSessionId: "orca_session_id:demo-1",
        model: "gemini-4-neon-high",
        ruleName: "gemini-4-neon",
        contextTokens: 185_000,
        userTurns: 3,
        anchorMs: 1_700_000_000_000,
        fireAtMs: 1_700_001_200_000,
        expiresAtMs: 1_700_001_680_000,
        remainingSeconds: 645
      }
    ],
    recentEvents: [
      {
        ts: "2026-12-10T01:00:00.000Z",
        tsMs: 1_700_000_000_000,
        event: "stop",
        decision: "scheduled",
        conversationId: "conv-1",
        model: "gemini-4-neon-high",
        contextTokens: 185_000
      }
    ],
    rules: [
      {
        name: "gemini-4-neon",
        modelPattern: "^gemini-4-neon",
        minContextTokens: 150_000,
        idleMinutes: 20,
        maxIdleMinutes: 28
      }
    ],
    updatedAtMs: 1_700_000_555_000,
    ...overrides
  };
}

describe("panel.tsx", () => {
  test("renders status in English, toggles dry-run, installs/uninstalls hook, and responds to worker posts", async () => {
    let state = makeSnapshot();
    const host = mockHost({
      settings: { language: "en" },
      requests: {
        status: () => state,
        refresh: () => state,
        toggleDryRun: () => {
          state = makeSnapshot({ dryRun: !state.dryRun, language: "en" });
          return state;
        },
        installHook: () => {
          state = makeSnapshot({
            dryRun: state.dryRun,
            language: "en",
            hookActionMessage: "Installed hook into /tmp/hooks.json",
            hookStatus: {
              ...state.hookStatus,
              status: "installed",
              currentCommand: state.hookStatus.expectedCommand,
              reason: "PreInvocation and Stop hooks point to this plugin's hook script and socket."
            }
          });
          return state;
        },
        uninstallHook: () => {
          state = makeSnapshot({
            dryRun: state.dryRun,
            language: "en",
            hookActionMessage: "Removed auto-compact from /tmp/hooks.json",
            hookStatus: {
              ...state.hookStatus,
              status: "not_installed",
              currentCommand: null
            }
          });
          return state;
        }
      }
    });

    const view = await mount(panel, { host, locale: "en-US" });
    try {
      assert.ok(view.find({ text: "DRY-RUN" }));
      assert.ok(view.find({ text: "Not Installed" }));
      assert.ok(view.find({ label: "Pending Timers (1)" }));
      assert.deepEqual(view.rowsOf({ label: "Pending compaction timers" }), ["conv-1"]);

      await view.press({ text: "Switch to Live" });
      assert.ok(view.find({ text: "LIVE" }));
      assert.ok(view.find({ text: "Switch to Dry-Run" }));

      await view.press({ text: "Install Hook" });
      assert.ok(view.find({ text: "Installed" }));

      await view.press({ text: "Uninstall Hook" });
      assert.ok(view.find({ text: "Not Installed" }));

      // Live worker event update clears pending list
      await view.post("status.changed", makeSnapshot({ pending: [], dryRun: false, language: "en" }));
      assert.ok(view.find({ label: "Pending Timers (0)" }));
      assert.ok(view.find({ label: "No pending timers" }));

      assert.deepEqual(view.errors, []);
      assert.deepEqual(view.warnings, []);
      assert.deepEqual(view.refusals, []);
    } finally {
      await view.unmount();
    }
  });

  test("follows Orca env.locale when language=auto, syncs uiLocale to storage/worker, and switches languages live", async () => {
    const receivedUiLocales: Array<string | undefined> = [];
    let state = makeSnapshot({
      locale: "ja",
      recentEvents: [
        {
          ts: "2026-12-10T01:00:00.000Z",
          tsMs: 1_700_000_000_000,
          event: "stop",
          decision: "skipped",
          reason: "below_token_threshold",
          conversationId: "conv-1",
          model: "gemini-4-neon-high",
          contextTokens: 95_000
        }
      ]
    });

    const host = mockHost({
      settings: { language: "auto" },
      requests: {
        status: (input) => {
          receivedUiLocales.push(input?.uiLocale);
          return state;
        },
        refresh: (input) => {
          receivedUiLocales.push(input?.uiLocale);
          return state;
        },
        toggleDryRun: () => {
          state = { ...state, dryRun: !state.dryRun };
          return state;
        },
        installHook: () => {
          state = {
            ...state,
            hookStatus: {
              ...state.hookStatus,
              status: "installed",
              currentCommand: state.hookStatus.expectedCommand
            }
          };
          return state;
        }
      }
    });

    const view = await mount(panel, { host, locale: "ja-JP" });
    try {
      assert.equal(host.data().storage.uiLocale, "ja-JP");
      assert.deepEqual(receivedUiLocales, ["ja-JP"]);

      assert.ok(view.find({ text: "ドライラン" }));
      assert.ok(view.find({ text: "未インストール" }));
      assert.ok(view.find({ label: "待機中のタイマー (1)" }));
      assert.ok(view.find({ label: "待機中のコンパクションタイマー" }));
      assert.ok(view.find({ text: /スキップ/ }));
      assert.ok(view.find({ text: /トークンしきい値未満/ }));

      await view.press({ text: "ライブに切り替え" });
      assert.ok(view.find({ text: "ライブ" }));
      assert.ok(view.find({ text: "ドライランに切り替え" }));

      await view.press({ text: "フックをインストール" });
      assert.ok(view.find({ text: "インストール済み" }));

      // Worker pushes explicit English setting -> UI switches to English immediately
      await view.post(
        "status.changed",
        makeSnapshot({
          dryRun: false,
          language: "en",
          locale: "en",
          pending: []
        })
      );
      assert.ok(view.find({ text: "LIVE" }));
      assert.ok(view.find({ label: "Pending Timers (0)" }));
      assert.ok(view.find({ label: "No pending timers" }));

      assert.deepEqual(view.errors, []);
      assert.deepEqual(view.warnings, []);
      assert.deepEqual(view.refusals, []);
    } finally {
      await view.unmount();
    }
  });

  test("explicit language=ja setting overrides English env.locale", async () => {
    const state = makeSnapshot({ language: "ja", locale: "ja" });
    const host = mockHost({
      settings: { language: "ja" },
      requests: {
        status: () => state
      }
    });

    const view = await mount(panel, { host, locale: "en-US" });
    try {
      assert.ok(view.find({ text: "ドライラン" }));
      assert.ok(view.find({ text: "未インストール" }));
      assert.ok(view.find({ label: "待機中のタイマー (1)" }));
      assert.deepEqual(view.errors, []);
      assert.deepEqual(view.warnings, []);
      assert.deepEqual(view.refusals, []);
    } finally {
      await view.unmount();
    }
  });
});
