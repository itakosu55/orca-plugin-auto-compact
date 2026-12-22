import { assert, describe, test } from "orca/testing";
import { resolveConfigFromSettings, type LoadedConfig, type PluginSettingsInput } from "./config.ts";
import { evaluateTranscript } from "./evaluator.ts";
import type { TranscriptSummary } from "./transcript.ts";

function makeConfig(overrides: PluginSettingsInput = {}): LoadedConfig {
  return resolveConfigFromSettings(overrides, {
    homeDir: "/tmp/oac-plugin-eval-home"
  }).config;
}

function makeTranscript(overrides: Partial<TranscriptSummary> = {}): TranscriptSummary {
  const createdAtIso = "2026-12-10T01:00:00.000Z";
  return {
    exists: true,
    userTurns: 3,
    lastUserInputStepIndex: 10,
    lastStepType: "PLANNER_RESPONSE",
    lastStepIndex: 11,
    hasCheckpointAfterLastUserInput: false,
    lastPlanner: {
      stepIndex: 11,
      model: "gemini-4-neon-high",
      inputTokens: 10_000,
      cacheReadTokens: 170_000,
      outputTokens: 500,
      contextTokens: 180_000,
      createdAtMs: Date.parse(createdAtIso),
      createdAtIso
    },
    parseErrors: 0,
    totalLines: 12,
    ...overrides
  };
}

describe("evaluateTranscript", () => {
  const anchorMs = Date.parse("2026-12-10T01:00:00.000Z");

  test("skips when not fullyIdle", () => {
    const res = evaluateTranscript(makeTranscript(), makeConfig(), {
      fullyIdle: false,
      nowMs: anchorMs + 25 * 60_000
    });
    assert.deepEqual(res, { action: "skip", reason: "not_fully_idle" });
  });

  test("skips when model does not match any rule", () => {
    const t = makeTranscript();
    t.lastPlanner!.model = "gemini-4-hydrogen-high";
    const res = evaluateTranscript(t, makeConfig(), {
      fullyIdle: true,
      nowMs: anchorMs + 25 * 60_000
    });
    assert.equal(res.action, "skip");
    if (res.action === "skip") {
      assert.equal(res.reason, "model_not_matched");
    }
  });

  test("skips sessions below minUserTurns", () => {
    const res = evaluateTranscript(makeTranscript({ userTurns: 1 }), makeConfig(), {
      fullyIdle: true,
      nowMs: anchorMs + 25 * 60_000
    });
    assert.equal(res.action, "skip");
    if (res.action === "skip") {
      assert.equal(res.reason, "below_min_turns");
    }
  });

  test("skips below token threshold", () => {
    const t = makeTranscript();
    t.lastPlanner!.contextTokens = 149_999;
    const res = evaluateTranscript(t, makeConfig(), {
      fullyIdle: true,
      nowMs: anchorMs + 25 * 60_000
    });
    assert.equal(res.action, "skip");
    if (res.action === "skip") {
      assert.equal(res.reason, "below_token_threshold");
    }
  });

  test("skips when checkpoint already exists after last user input", () => {
    const res = evaluateTranscript(
      makeTranscript({ hasCheckpointAfterLastUserInput: true }),
      makeConfig(),
      { fullyIdle: true, nowMs: anchorMs + 25 * 60_000 }
    );
    assert.equal(res.action, "skip");
    if (res.action === "skip") {
      assert.equal(res.reason, "already_compacted");
    }
  });

  test("skips when sessionState already compacted or dry-run handled", () => {
    const resLive = evaluateTranscript(makeTranscript(), makeConfig({ dryRun: false }), {
      fullyIdle: true,
      nowMs: anchorMs + 25 * 60_000,
      sessionState: { lastCompactedUserTurnStepIndex: 10 }
    });
    assert.equal(resLive.action, "skip");
    if (resLive.action === "skip") {
      assert.equal(resLive.reason, "already_compacted_in_state");
    }

    const resDry = evaluateTranscript(makeTranscript(), makeConfig({ dryRun: true }), {
      fullyIdle: true,
      nowMs: anchorMs + 25 * 60_000,
      sessionState: { lastDryRunPlannerStepIndex: 11 }
    });
    assert.equal(resDry.action, "skip");
    if (resDry.action === "skip") {
      assert.equal(resDry.reason, "already_dry_run_handled");
    }
  });

  test("enforces excludeWorkspaces and includeWorkspaces", () => {
    const excluded = evaluateTranscript(
      makeTranscript(),
      makeConfig({ excludeWorkspaces: "secret-repo" }),
      {
        fullyIdle: true,
        nowMs: anchorMs + 25 * 60_000,
        workspacePaths: ["/tmp/work/secret-repo"]
      }
    );
    assert.equal(excluded.action, "skip");
    if (excluded.action === "skip") {
      assert.equal(excluded.reason, "workspace_excluded");
    }

    const notIncluded = evaluateTranscript(
      makeTranscript(),
      makeConfig({ includeWorkspaces: "allowed-repo" }),
      {
        fullyIdle: true,
        nowMs: anchorMs + 25 * 60_000,
        workspace: "other-repo"
      }
    );
    assert.equal(notIncluded.action, "skip");
    if (notIncluded.action === "skip") {
      assert.equal(notIncluded.reason, "workspace_not_included");
    }

    const sessionCfg = makeConfig({
      includeSessions: "orca_session_id:sess-allowed-1\nsess-allowed-2"
    });
    const sessionMatchedBare = evaluateTranscript(makeTranscript(), sessionCfg, {
      fullyIdle: true,
      nowMs: anchorMs + 25 * 60_000,
      orcaSessionId: "sess-allowed-1"
    });
    assert.equal(sessionMatchedBare.action, "fire");

    const sessionMatchedPrefixed = evaluateTranscript(makeTranscript(), sessionCfg, {
      fullyIdle: true,
      nowMs: anchorMs + 25 * 60_000,
      orcaSessionId: "orca_session_id:sess-allowed-2"
    });
    assert.equal(sessionMatchedPrefixed.action, "fire");

    const sessionRejected = evaluateTranscript(makeTranscript(), sessionCfg, {
      fullyIdle: true,
      nowMs: anchorMs + 25 * 60_000,
      orcaSessionId: "sess-other"
    });
    assert.equal(sessionRejected.action, "skip");
    if (sessionRejected.action === "skip") {
      assert.equal(sessionRejected.reason, "session_not_included");
    }

    const sessionMissing = evaluateTranscript(makeTranscript(), sessionCfg, {
      fullyIdle: true,
      nowMs: anchorMs + 25 * 60_000
    });
    assert.equal(sessionMissing.action, "skip");
    if (sessionMissing.action === "skip") {
      assert.equal(sessionMissing.reason, "session_not_included");
    }

    const deferredUnknown = evaluateTranscript(
      makeTranscript(),
      makeConfig({ includeWorkspaces: "allowed-repo" }),
      {
        fullyIdle: true,
        nowMs: anchorMs + 25 * 60_000,
        requireKnownWorkspace: false
      }
    );
    assert.equal(deferredUnknown.action, "fire");

    const strictUnknown = evaluateTranscript(
      makeTranscript(),
      makeConfig({ includeWorkspaces: "allowed-repo" }),
      {
        fullyIdle: true,
        nowMs: anchorMs + 25 * 60_000,
        requireKnownWorkspace: true
      }
    );
    assert.equal(strictUnknown.action, "skip");
    if (strictUnknown.action === "skip") {
      assert.equal(strictUnknown.reason, "workspace_not_included");
    }

    const normalizedExcluded = evaluateTranscript(
      makeTranscript(),
      makeConfig({ excludeWorkspaces: "/tmp/work/private" }),
      {
        fullyIdle: true,
        nowMs: anchorMs + 25 * 60_000,
        workspacePaths: ["/tmp/work/./private/project"]
      }
    );
    assert.equal(normalizedExcluded.action, "skip");
    if (normalizedExcluded.action === "skip") {
      assert.equal(normalizedExcluded.reason, "workspace_excluded");
    }

    const distinctPrefix = evaluateTranscript(
      makeTranscript(),
      makeConfig({ excludeWorkspaces: "/tmp/work/private" }),
      {
        fullyIdle: true,
        nowMs: anchorMs + 25 * 60_000,
        workspacePaths: ["/tmp/work/private-other/project"]
      }
    );
    assert.equal(distinctPrefix.action, "fire");
  });

  test("returns schedule before idleMinutes, fire within [idleMinutes, maxIdleMinutes], and stale_past_ttl after", () => {
    const cfg = makeConfig();
    const sched = evaluateTranscript(makeTranscript(), cfg, {
      fullyIdle: true,
      nowMs: anchorMs + 5 * 60_000
    });
    assert.equal(sched.action, "schedule");
    if (sched.action === "schedule") {
      assert.equal(sched.fireAtMs, anchorMs + 20 * 60_000);
      assert.equal(sched.expiresAtMs, anchorMs + 28 * 60_000);
    }

    const fire = evaluateTranscript(makeTranscript(), cfg, {
      fullyIdle: true,
      nowMs: anchorMs + 20 * 60_000
    });
    assert.equal(fire.action, "fire");

    const stale = evaluateTranscript(makeTranscript(), cfg, {
      fullyIdle: true,
      nowMs: anchorMs + 28 * 60_000 + 1
    });
    assert.equal(stale.action, "skip");
    if (stale.action === "skip") {
      assert.equal(stale.reason, "stale_past_ttl");
    }
  });

  test("applies gemini-4-carbon 30m/50m timings and custom rules precedence", () => {
    const t = makeTranscript();
    t.lastPlanner!.model = "gemini-4-carbon-high";
    const cfg = makeConfig();

    const sched = evaluateTranscript(t, cfg, {
      fullyIdle: true,
      nowMs: anchorMs + 25 * 60_000
    });
    assert.equal(sched.action, "schedule");

    const fire = evaluateTranscript(t, cfg, {
      fullyIdle: true,
      nowMs: anchorMs + 45 * 60_000
    });
    assert.equal(fire.action, "fire");

    const customCfg = makeConfig({
      customRulesJson: JSON.stringify([
        {
          name: "hydrogen",
          modelPattern: "^gemini-4-hydrogen",
          minContextTokens: 100_000,
          idleMinutes: 10,
          maxIdleMinutes: 20
        }
      ])
    });
    const th = makeTranscript();
    th.lastPlanner!.model = "gemini-4-hydrogen-high";
    const fireHydrogen = evaluateTranscript(th, customCfg, {
      fullyIdle: true,
      nowMs: anchorMs + 12 * 60_000
    });
    assert.equal(fireHydrogen.action, "fire");
    if (fireHydrogen.action === "fire") {
      assert.equal(fireHydrogen.rule.name, "hydrogen");
    }
  });
});
