import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, describe, test } from "orca/testing";
import { processHookInput } from "../scripts/hook.mjs";
import { resolveConfigFromSettings, type LoadedConfig } from "./config.ts";
import { AutoCompactDaemon } from "./daemon.ts";
import type {
  CompactTarget,
  OrcaClient,
  OrcaSendResult,
  OrcaSessionStateResult
} from "./orca-client.ts";
import type { EventLogRecord } from "./protocol.ts";

const tmpDirs: string[] = [];
const activeDaemons: AutoCompactDaemon[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oac-plugin-daemon-"));
  tmpDirs.push(dir);
  return dir;
}

class FakeOrcaClient implements OrcaClient {
  states = new Map<string, OrcaSessionStateResult>();
  sentCompacts: CompactTarget[] = [];
  sendResult: OrcaSendResult = { ok: true, stdout: '{"ok":true}' };

  async getSessionState(orcaSessionId: string): Promise<OrcaSessionStateResult> {
    return (
      this.states.get(orcaSessionId) ?? {
        found: false,
        kind: "unknown",
        state: null,
        workspace: null,
        repo: null,
        updatedAt: null,
        terminalHandle: null
      }
    );
  }

  async sendCompact(target: CompactTarget): Promise<OrcaSendResult> {
    this.sentCompacts.push(target);
    return this.sendResult;
  }
}

function makeTranscriptFile(
  dir: string,
  name: string,
  opts: {
    model?: string;
    contextTokens?: number;
    userTurns?: number;
    createdAtMs: number;
    hasCheckpointAfter?: boolean;
  }
): string {
  const model = opts.model ?? "gemini-4-neon-high";
  const tokens = opts.contextTokens ?? 200_000;
  const userTurns = opts.userTurns ?? 2;
  const lines: string[] = [];
  let step = 0;

  for (let i = 0; i < userTurns; i++) {
    lines.push(
      JSON.stringify({
        step_index: step++,
        type: "USER_INPUT",
        created_at: new Date(opts.createdAtMs - 10_000).toISOString(),
        content: `<USER_REQUEST>\nTurn ${i + 1}\n</USER_REQUEST>`
      })
    );
    lines.push(
      JSON.stringify({
        step_index: step++,
        type: "PLANNER_RESPONSE",
        created_at: new Date(opts.createdAtMs).toISOString(),
        model,
        input_tokens: 10_000,
        cache_read_tokens: Math.max(0, tokens - 10_000),
        output_tokens: 300
      })
    );
  }

  if (opts.hasCheckpointAfter) {
    lines.push(
      JSON.stringify({
        step_index: step++,
        type: "CHECKPOINT",
        created_at: new Date(opts.createdAtMs + 1000).toISOString()
      })
    );
  }

  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
  return filePath;
}

function makeTestConfig(
  dir: string,
  overrides: {
    dryRun?: boolean;
    idleMinutes?: number;
    maxIdleMinutes?: number;
    checkIntervalSeconds?: number;
  } = {}
): LoadedConfig {
  return resolveConfigFromSettings(
    {
      dryRun: overrides.dryRun ?? true,
      neonIdleMinutes: overrides.idleMinutes ?? 1,
      neonMaxIdleMinutes: overrides.maxIdleMinutes ?? 10,
      stateDir: dir
    },
    {
      homeDir: dir,
      checkIntervalSeconds: overrides.checkIntervalSeconds ?? 5
    }
  ).config;
}

function readEvents(eventsPath: string): EventLogRecord[] {
  if (!fs.existsSync(eventsPath)) return [];
  return fs
    .readFileSync(eventsPath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as EventLogRecord);
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    await activeDaemons.pop()!.stop();
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("AutoCompactDaemon", () => {
  test("logs dry_run_would_compact without calling sendCompact and deduplicates repeated stops", async () => {
    const dir = makeTempDir();
    let nowMs = 1_700_000_000_000;
    const cfg = makeTestConfig(dir, { dryRun: true, idleMinutes: 1, maxIdleMinutes: 10 });
    const fakeOrca = new FakeOrcaClient();
    fakeOrca.states.set("sess-1", {
      found: true,
      kind: "chat",
      state: "done",
      workspace: "feat-dry-run",
      repo: "orca-plugin-auto-compact",
      updatedAt: nowMs,
      terminalHandle: null
    });

    let dryRunCallbackCount = 0;
    const daemon = new AutoCompactDaemon({
      config: cfg,
      orcaClient: fakeOrca,
      now: () => nowMs,
      logger: () => {},
      onDryRunMatch: () => {
        dryRunCallbackCount += 1;
      }
    });
    activeDaemons.push(daemon);
    await daemon.start();

    const transcriptPath = makeTranscriptFile(dir, "t1.jsonl", { createdAtMs: nowMs });

    const stopOut = await processHookInput(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId: "conv-dry-1",
        transcriptPath,
        fullyIdle: true,
        terminationReason: "end_turn"
      }),
      {
        socketPath: cfg.socketPath,
        env: { ORCA_AGENT_SESSION_ID: "sess-1" },
        now: () => nowMs
      }
    );
    assert.equal(stopOut, '{"decision":""}');
    assert.equal(daemon.getPending().length, 1);

    nowMs += 65_000;
    await daemon.processDueTimers();

    assert.equal(fakeOrca.sentCompacts.length, 0);
    assert.equal(dryRunCallbackCount, 1);
    assert.equal(daemon.getPending().length, 0);
    const events = readEvents(cfg.eventsLogPath);
    assert.deepEqual(
      events.map((e) => e.decision),
      ["scheduled", "dry_run_would_compact"]
    );
    assert.deepEqual(
      daemon.getRecentEvents().map((e) => e.decision),
      ["dry_run_would_compact", "scheduled"]
    );

    await processHookInput(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId: "conv-dry-1",
        transcriptPath,
        fullyIdle: true
      }),
      { socketPath: cfg.socketPath, env: { ORCA_AGENT_SESSION_ID: "sess-1" } }
    );
    const eventsAfter = readEvents(cfg.eventsLogPath);
    assert.equal(eventsAfter[eventsAfter.length - 1]?.reason, "already_dry_run_handled");
  });

  test("cancels pending timer when PreInvocation invocationNum=0 arrives", async () => {
    const dir = makeTempDir();
    const nowMs = 1_700_000_000_000;
    const cfg = makeTestConfig(dir, { dryRun: true, idleMinutes: 20, maxIdleMinutes: 28 });
    const daemon = new AutoCompactDaemon({
      config: cfg,
      orcaClient: new FakeOrcaClient(),
      now: () => nowMs,
      logger: () => {}
    });
    activeDaemons.push(daemon);
    await daemon.start();

    const transcriptPath = makeTranscriptFile(dir, "t-cancel.jsonl", { createdAtMs: nowMs });

    await processHookInput(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId: "conv-cancel",
        transcriptPath,
        fullyIdle: true
      }),
      { socketPath: cfg.socketPath, env: { ORCA_AGENT_SESSION_ID: "sess-cancel" } }
    );
    assert.equal(daemon.getPending().length, 1);

    const preOut = await processHookInput(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-cancel",
        invocationNum: 0
      }),
      { socketPath: cfg.socketPath, env: { ORCA_AGENT_SESSION_ID: "sess-cancel" } }
    );
    assert.equal(preOut, "{}");
    assert.equal(daemon.getPending().length, 0);

    const events = readEvents(cfg.eventsLogPath);
    assert.deepEqual(
      events.map((e) => e.decision),
      ["scheduled", "canceled_by_new_turn"]
    );
  });

  test("skips firing when pre-fire check sees Orca state=working, transcript_advanced, or stale_past_ttl", async () => {
    const dir = makeTempDir();
    let nowMs = 1_700_000_000_000;
    const cfg = makeTestConfig(dir, { dryRun: false, idleMinutes: 1, maxIdleMinutes: 5 });
    const fakeOrca = new FakeOrcaClient();
    fakeOrca.states.set("sess-work", {
      found: true,
      kind: "chat",
      state: "working",
      workspace: "w",
      repo: "r",
      updatedAt: nowMs,
      terminalHandle: null
    });
    fakeOrca.states.set("sess-done", {
      found: true,
      kind: "chat",
      state: "done",
      workspace: "w",
      repo: "r",
      updatedAt: nowMs,
      terminalHandle: null
    });

    let compactedEvents = 0;
    const daemon = new AutoCompactDaemon({
      config: cfg,
      orcaClient: fakeOrca,
      now: () => nowMs,
      logger: () => {},
      onCompacted: () => {
        compactedEvents += 1;
      }
    });
    activeDaemons.push(daemon);
    await daemon.start();

    const tWork = makeTranscriptFile(dir, "work.jsonl", { createdAtMs: nowMs });
    const tDone = makeTranscriptFile(dir, "done.jsonl", { createdAtMs: nowMs });
    const tAdv = makeTranscriptFile(dir, "adv.jsonl", { createdAtMs: nowMs });

    await processHookInput(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId: "conv-work",
        transcriptPath: tWork,
        fullyIdle: true
      }),
      { socketPath: cfg.socketPath, env: { ORCA_AGENT_SESSION_ID: "sess-work" } }
    );
    await processHookInput(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId: "conv-done",
        transcriptPath: tDone,
        fullyIdle: true
      }),
      { socketPath: cfg.socketPath, env: { ORCA_AGENT_SESSION_ID: "sess-done" } }
    );
    await processHookInput(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId: "conv-adv",
        transcriptPath: tAdv,
        fullyIdle: true
      }),
      { socketPath: cfg.socketPath, env: { ORCA_AGENT_SESSION_ID: "sess-done" } }
    );

    // Mutate tAdv before firing to verify transcript_advanced guard
    makeTranscriptFile(dir, "adv.jsonl", { createdAtMs: nowMs, userTurns: 3 });

    nowMs += 2 * 60_000;
    await daemon.processDueTimers();

    const tLate = makeTranscriptFile(dir, "late.jsonl", { createdAtMs: nowMs - 6 * 60_000 });
    await processHookInput(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId: "conv-late",
        transcriptPath: tLate,
        fullyIdle: true
      }),
      { socketPath: cfg.socketPath, env: { ORCA_AGENT_SESSION_ID: "sess-done" } }
    );

    const events = readEvents(cfg.eventsLogPath);
    assert.equal(
      events.find((e) => e.conversationId === "conv-work" && e.decision === "skipped")?.reason,
      "session_not_done"
    );
    assert.equal(
      events.find((e) => e.conversationId === "conv-adv" && e.decision === "skipped")?.reason,
      "transcript_advanced"
    );
    assert.equal(
      events.find((e) => e.conversationId === "conv-late" && e.decision === "skipped")?.reason,
      "stale_past_ttl"
    );

    assert.equal(compactedEvents, 1);
    assert.deepEqual(fakeOrca.sentCompacts, [
      { kind: "chat", orcaSessionId: "sess-done", terminalHandle: null }
    ]);
  });

  test("persists pending timers across daemon restart and fires via wakeup timer", async () => {
    const dir = makeTempDir();
    const realStart = Date.now();
    const cfgSlow = makeTestConfig(dir, {
      dryRun: false,
      idleMinutes: 0.005,
      maxIdleMinutes: 5,
      checkIntervalSeconds: 30
    });
    const fakeOrca = new FakeOrcaClient();
    fakeOrca.states.set("sess-persist", {
      found: true,
      kind: "terminal",
      state: "done",
      workspace: "w",
      repo: "r",
      updatedAt: realStart,
      terminalHandle: "term-42"
    });

    const daemonA = new AutoCompactDaemon({
      config: cfgSlow,
      orcaClient: fakeOrca,
      logger: () => {}
    });
    await daemonA.start();

    const transcriptPath = makeTranscriptFile(dir, "persist.jsonl", {
      createdAtMs: Date.now()
    });

    await processHookInput(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId: "conv-persist",
        transcriptPath,
        fullyIdle: true
      }),
      {
        socketPath: cfgSlow.socketPath,
        env: { ORCA_AGENT_SESSION_ID: "sess-persist", ORCA_TERMINAL_HANDLE: "term-42" }
      }
    );
    assert.equal(daemonA.getPending().length, 1);
    await daemonA.stop();

    const daemonB = new AutoCompactDaemon({
      config: cfgSlow,
      orcaClient: fakeOrca,
      logger: () => {}
    });
    activeDaemons.push(daemonB);
    await daemonB.start();

    await waitFor(() => fakeOrca.sentCompacts.length === 1, 3000);
    assert.deepEqual(fakeOrca.sentCompacts[0], {
      kind: "terminal",
      orcaSessionId: "sess-persist",
      terminalHandle: "term-42"
    });
    assert.equal(daemonB.getPending().length, 0);
  });

  test("refuses to unlink a non-socket file at socketPath", async () => {
    const dir = makeTempDir();
    const cfg = makeTestConfig(dir);
    fs.writeFileSync(cfg.socketPath, "do not delete me", "utf8");

    const daemon = new AutoCompactDaemon({
      config: cfg,
      orcaClient: new FakeOrcaClient(),
      logger: () => {}
    });
    await assert.rejects(() => daemon.start(), /Refusing to remove non-socket file/);
    assert.equal(fs.readFileSync(cfg.socketPath, "utf8"), "do not delete me");
  });
});
