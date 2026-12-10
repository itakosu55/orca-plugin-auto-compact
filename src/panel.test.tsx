import { assert, describe, mockHost, mount, test } from "orca/testing";
import * as panel from "./panel.tsx";
import type { PluginStatusSnapshot } from "./protocol.ts";

function makeSnapshot(overrides: Partial<PluginStatusSnapshot> = {}): PluginStatusSnapshot {
  return {
    running: true,
    dryRun: true,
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
  test("renders status, toggles dry-run, installs/uninstalls hook, and responds to worker posts", async () => {
    let state = makeSnapshot();
    const host = mockHost({
      requests: {
        status: () => state,
        refresh: () => state,
        toggleDryRun: () => {
          state = makeSnapshot({ dryRun: !state.dryRun });
          return state;
        },
        installHook: () => {
          state = makeSnapshot({
            dryRun: state.dryRun,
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

    const view = await mount(panel, { host });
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
      await view.post("status.changed", makeSnapshot({ pending: [], dryRun: false }));
      assert.ok(view.find({ label: "Pending Timers (0)" }));
      assert.ok(view.find({ label: "No pending timers" }));

      assert.deepEqual(view.errors, []);
      assert.deepEqual(view.warnings, []);
      assert.deepEqual(view.refusals, []);
    } finally {
      await view.unmount();
    }
  });
});
