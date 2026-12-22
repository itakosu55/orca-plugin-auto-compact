import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import type { LoadedConfig } from "./config.ts";
import { evaluateTranscript, type SessionCompactionState } from "./evaluator.ts";
import { atomicWriteFile, ensureParentDir } from "./fs-utils.ts";
import { CliOrcaClient, type OrcaClient } from "./orca-client.ts";
import type { DaemonStats, EventLogRecord } from "./protocol.ts";
import { parseTranscript } from "./transcript.ts";

export interface PendingTimerState {
  timerId?: string;
  conversationId: string;
  transcriptPath: string;
  orcaSessionId: string | null;
  terminalHandle: string | null;
  workspacePaths: string[];
  cwd: string | null;
  fullyIdle: boolean;
  terminationReason: string | null;
  ruleName: string;
  model: string;
  contextTokens: number;
  userTurns: number;
  lastPlannerStepIndex: number;
  lastUserInputStepIndex: number | null;
  anchorMs: number;
  fireAtMs: number;
  expiresAtMs: number;
  scheduledAtMs: number;
}

export interface PersistedSessionState extends SessionCompactionState {
  updatedAtMs: number;
}

export interface PersistedDaemonState {
  version: 1;
  pending: Record<string, PendingTimerState>;
  sessions: Record<string, PersistedSessionState>;
}

export interface StopHookMessage {
  event: "stop";
  conversationId: string;
  transcriptPath: string;
  orcaSessionId?: string | null;
  terminalHandle?: string | null;
  workspacePaths?: string[];
  cwd?: string | null;
  fullyIdle: boolean;
  terminationReason?: string | null;
  receivedAtMs?: number;
}

export interface TurnStartHookMessage {
  event: "turn_start";
  conversationId: string;
  orcaSessionId?: string | null;
  receivedAtMs?: number;
}

export interface CompactEventInfo {
  conversationId: string;
  orcaSessionId: string | null;
  model: string;
  contextTokens: number;
  userTurns: number;
  ruleName: string;
}

export interface DaemonOptions {
  config: LoadedConfig;
  orcaClient?: OrcaClient;
  now?: () => number;
  logger?: (level: "info" | "warn" | "error", msg: string) => void;
  onStateChange?: () => void;
  onCompacted?: (info: CompactEventInfo) => void;
  onDryRunMatch?: (info: CompactEventInfo) => void;
}

const MAX_SOCKET_LINE_BYTES = 64 * 1024;
const MAX_PERSISTED_SESSIONS = 1000;
const MAX_RECENT_EVENTS = 50;
const SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SHUTDOWN_SOCKET_DRAIN_MS = 500;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function acquireStartupLock(lockPath: string): Promise<() => void> {
  const maxAttempts = 20;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const tmpLockPath = `${lockPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(tmpLockPath, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
      fs.linkSync(tmpLockPath, lockPath);
      return () => {
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {
          // Ignore lock cleanup errors.
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      let stale = false;
      try {
        const content = fs.readFileSync(lockPath, "utf8").trim();
        const pid = Number.parseInt(content, 10);
        if (Number.isInteger(pid) && pid > 0) {
          if (!isPidAlive(pid)) {
            stale = true;
          }
        } else if (content.length === 0) {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 2000) {
            stale = true;
          }
        }
      } catch {
        // Lock might have just been removed or is unreadable.
      }
      if (stale) {
        try {
          fs.rmSync(lockPath, { force: true });
          continue;
        } catch {
          // Another process may have removed or replaced it.
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      try {
        fs.rmSync(tmpLockPath, { force: true });
      } catch {
        // Ignore temp lock cleanup errors.
      }
    }
  }
  throw new Error(`Timed out waiting for startup lock at ${lockPath}`);
}

function defaultLogger(level: "info" | "warn" | "error", msg: string): void {
  const line = `[${new Date().toISOString()}] [${level}] ${msg}`;
  if (level === "error") {
    console.error(line);
  } else {
    console.log(line);
  }
}

function emptyState(): PersistedDaemonState {
  return { version: 1, pending: {}, sessions: {} };
}

function isObjectRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function stripUndefinedFields<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as T;
}

async function isSocketActive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const client = net.createConnection({ path: socketPath });
    let settled = false;
    const finish = (active: boolean) => {
      if (settled) return;
      settled = true;
      client.destroy();
      resolve(active);
    };
    const timer = setTimeout(() => finish(false), 300);
    client.once("connect", () => {
      clearTimeout(timer);
      finish(true);
    });
    client.once("error", () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

export class AutoCompactDaemon {
  private config: LoadedConfig;
  private orcaClient: OrcaClient;
  private readonly customOrcaClient: boolean;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;
  private readonly onStateChange?: () => void;
  private readonly onCompacted?: (info: CompactEventInfo) => void;
  private readonly onDryRunMatch?: (info: CompactEventInfo) => void;
  private state: PersistedDaemonState;
  private recentEvents: EventLogRecord[];
  private stats: DaemonStats;
  private server: net.Server | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private wakeupTimer: ReturnType<typeof setTimeout> | null = null;
  private processingDue = false;
  private recheckRequested = false;
  private dueRunPromise: Promise<void> | null = null;
  private running = false;
  private shuttingDown = false;
  private stateDirty = false;
  private activeSockets = new Set<net.Socket>();
  private convTurnGenerations = new Map<string, number>();
  private orcaTurnGenerations = new Map<string, number>();

  constructor(options: DaemonOptions) {
    this.config = options.config;
    this.customOrcaClient = Boolean(options.orcaClient);
    this.orcaClient = options.orcaClient ?? new CliOrcaClient(this.config.orcaCliCommand);
    this.now = options.now ?? (() => Date.now());
    this.log = options.logger ?? defaultLogger;
    this.onStateChange = options.onStateChange;
    this.onCompacted = options.onCompacted;
    this.onDryRunMatch = options.onDryRunMatch;
    this.state = emptyState();
    this.recentEvents = [];
    this.stats = {
      startedAtMs: this.now(),
      stopsReceived: 0,
      turnStartsReceived: 0,
      compactedCount: 0,
      dryRunCount: 0,
      skippedCount: 0,
      canceledCount: 0,
      errorCount: 0
    };
  }

  isRunning(): boolean {
    return this.running;
  }

  getConfig(): LoadedConfig {
    return this.config;
  }

  getStats(): DaemonStats {
    return { ...this.stats };
  }

  getPending(): PendingTimerState[] {
    return Object.values(this.state.pending).sort((a, b) => a.fireAtMs - b.fireAtMs);
  }

  getRecentEvents(limit = MAX_RECENT_EVENTS): EventLogRecord[] {
    return this.recentEvents.slice(0, limit).map((ev) => stripUndefinedFields({ ...ev }));
  }

  updateConfig(nextConfig: LoadedConfig): void {
    const prevCli = this.config.orcaCliCommand;
    this.config = nextConfig;
    if (!this.customOrcaClient && nextConfig.orcaCliCommand !== prevCli) {
      this.orcaClient = new CliOrcaClient(nextConfig.orcaCliCommand);
    }
    if (this.running) {
      this.startTimers();
      this.triggerDueProcessing();
    }
    this.emitStateChange();
  }

  private emitStateChange(): void {
    try {
      this.onStateChange?.();
    } catch {
      // Never let UI listener errors disrupt daemon state.
    }
  }

  private getTurnGeneration(convId: string, orcaId: string | null): { convGen: number; orcaGen: number } {
    return {
      convGen: convId ? (this.convTurnGenerations.get(convId) ?? 0) : 0,
      orcaGen: orcaId ? (this.orcaTurnGenerations.get(orcaId) ?? 0) : 0
    };
  }

  private bumpTurnGeneration(convId: string, orcaId: string | null): void {
    if (convId) {
      this.convTurnGenerations.set(convId, (this.convTurnGenerations.get(convId) ?? 0) + 1);
    }
    if (orcaId) {
      this.orcaTurnGenerations.set(orcaId, (this.orcaTurnGenerations.get(orcaId) ?? 0) + 1);
    }
  }

  private isSamePending(item: PendingTimerState): boolean {
    const current = this.state.pending[item.conversationId];
    if (!current) {
      return false;
    }
    if (item.timerId && current.timerId) {
      return current.timerId === item.timerId;
    }
    return current === item;
  }

  private loadState(): PersistedDaemonState {
    const statePath = this.config.statePath;
    if (!fs.existsSync(statePath)) {
      return emptyState();
    }
    try {
      const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as unknown;
      if (!isObjectRecord(raw)) {
        return emptyState();
      }
      const pending = isObjectRecord(raw.pending)
        ? (raw.pending as Record<string, PendingTimerState>)
        : {};
      for (const item of Object.values(pending)) {
        if (!item.timerId) {
          item.timerId = crypto.randomUUID();
        }
      }
      const sessions = isObjectRecord(raw.sessions)
        ? (raw.sessions as Record<string, PersistedSessionState>)
        : {};
      return { version: 1, pending, sessions };
    } catch (err) {
      this.log(
        "warn",
        `Failed to parse state file ${statePath}, starting fresh: ${err instanceof Error ? err.message : String(err)}`
      );
      return emptyState();
    }
  }

  private loadRecentEvents(): EventLogRecord[] {
    const logPath = this.config.eventsLogPath;
    if (!fs.existsSync(logPath)) {
      return [];
    }
    try {
      const raw = fs.readFileSync(logPath, "utf8");
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const tail = lines.slice(-MAX_RECENT_EVENTS);
      const records: EventLogRecord[] = [];
      for (let i = tail.length - 1; i >= 0; i--) {
        try {
          const parsed = JSON.parse(tail[i]!) as unknown;
          if (isObjectRecord(parsed) && typeof parsed.decision === "string") {
            records.push(stripUndefinedFields(parsed) as unknown as EventLogRecord);
          }
        } catch {
          // Ignore malformed log line.
        }
      }
      return records;
    } catch {
      return [];
    }
  }

  private saveState(): void {
    const nowMs = this.now();
    const sessionEntries = Object.entries(this.state.sessions);
    if (sessionEntries.length > MAX_PERSISTED_SESSIONS) {
      const cutoff = nowMs - SESSION_RETENTION_MS;
      const pruned: Record<string, PersistedSessionState> = {};
      for (const [key, val] of sessionEntries) {
        if (val.updatedAtMs >= cutoff) {
          pruned[key] = val;
        }
      }
      this.state.sessions = pruned;
    }

    atomicWriteFile(this.config.statePath, `${JSON.stringify(this.state, null, 2)}\n`, 0o600);
    this.stateDirty = false;
  }

  private trySaveStateNoRollback(context: string): boolean {
    try {
      this.saveState();
      return true;
    } catch (err) {
      this.stateDirty = true;
      this.log(
        "error",
        `Failed to persist state (${context}); will retry: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  }

  private flushDirtyStateIfNeeded(): void {
    if (this.stateDirty) {
      this.trySaveStateNoRollback("deferred_retry");
    }
  }

  /**
   * Executes a state mutation and persists it atomically. If persistence fails,
   * rolls back the in-memory `pending` and `sessions` entries for `conversationId`.
   */
  private commitStateMutation(conversationId: string, mutate: () => void): boolean {
    const hadPending = Object.prototype.hasOwnProperty.call(this.state.pending, conversationId);
    const prevPending = hadPending ? this.state.pending[conversationId] : undefined;
    const hadSession = Object.prototype.hasOwnProperty.call(this.state.sessions, conversationId);
    const prevSession = hadSession ? this.state.sessions[conversationId] : undefined;

    mutate();
    try {
      this.saveState();
      return true;
    } catch (err) {
      if (hadPending && prevPending !== undefined) {
        this.state.pending[conversationId] = prevPending;
      } else {
        delete this.state.pending[conversationId];
      }
      if (hadSession && prevSession !== undefined) {
        this.state.sessions[conversationId] = prevSession;
      } else {
        delete this.state.sessions[conversationId];
      }
      this.log(
        "error",
        `Failed to persist state for conv=${conversationId}: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  }

  private appendEvent(record: Omit<EventLogRecord, "ts" | "tsMs">): void {
    const nowMs = this.now();
    const fullRecord = stripUndefinedFields({
      ts: new Date(nowMs).toISOString(),
      tsMs: nowMs,
      ...record
    }) as EventLogRecord;
    this.recentEvents.unshift(fullRecord);
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.length = MAX_RECENT_EVENTS;
    }
    try {
      ensureParentDir(this.config.eventsLogPath);
      fs.appendFileSync(this.config.eventsLogPath, `${JSON.stringify(fullRecord)}\n`, {
        encoding: "utf8",
        mode: 0o600
      });
    } catch (err) {
      this.log(
        "error",
        `Failed to append event log ${this.config.eventsLogPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.shuttingDown = false;
    const socketPath = this.config.socketPath;
    ensureParentDir(socketPath);

    const releaseLock = await acquireStartupLock(`${socketPath}.lock`);
    try {
      let existingStat: fs.Stats | null = null;
      try {
        existingStat = fs.lstatSync(socketPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }

      if (existingStat) {
        if (!existingStat.isSocket()) {
          throw new Error(`Refusing to remove non-socket file at socketPath: ${socketPath}`);
        }
        const active = await isSocketActive(socketPath);
        if (active) {
          throw new Error(`Another daemon is already listening on ${socketPath}`);
        }
        fs.rmSync(socketPath, { force: true });
      }

      this.state = this.loadState();
      this.recentEvents = this.loadRecentEvents();
      this.server = net.createServer((socket) => this.handleConnection(socket));

      await new Promise<void>((resolve, reject) => {
        const srv = this.server!;
        const onErr = (err: Error) => {
          srv.removeListener("listening", onListen);
          reject(err);
        };
        const onListen = () => {
          srv.removeListener("error", onErr);
          try {
            fs.chmodSync(socketPath, 0o600);
          } catch (err) {
            this.log("warn", `Failed to chmod socket ${socketPath}: ${String(err)}`);
          }
          resolve();
        };
        srv.once("error", onErr);
        srv.once("listening", onListen);
        srv.listen(socketPath);
      });
    } finally {
      releaseLock();
    }

    this.running = true;
    this.startTimers();
    this.log(
      "info",
      `Daemon listening on ${socketPath} (dryRun=${this.config.dryRun}, interval=${this.config.checkIntervalSeconds}s, pending=${Object.keys(this.state.pending).length})`
    );
    this.emitStateChange();
    this.triggerDueProcessing();
  }

  async stop(): Promise<void> {
    if (!this.running && !this.server && !this.dueRunPromise) {
      return;
    }
    this.shuttingDown = true;
    this.running = false;
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (this.wakeupTimer) {
      clearTimeout(this.wakeupTimer);
      this.wakeupTimer = null;
    }

    if (this.dueRunPromise) {
      try {
        await this.dueRunPromise;
      } catch {
        // Already logged inside processDueTimers.
      }
    }

    try {
      this.saveState();
    } catch (err) {
      this.log("error", `Failed to save state on shutdown: ${String(err)}`);
    }

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(drainTimer);
          resolve();
        };
        const drainTimer = setTimeout(() => {
          for (const sock of this.activeSockets) {
            sock.destroy();
          }
          done();
        }, SHUTDOWN_SOCKET_DRAIN_MS);
        (drainTimer as unknown as { unref?: () => void }).unref?.();
        srv.close(done);
      });
    }

    this.log("info", "Daemon stopped cleanly");
  }

  private triggerDueProcessing(): void {
    this.processDueTimers().catch((err) => {
      this.log(
        "error",
        `Unexpected error processing due timers: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }

  private startTimers(): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
    }
    const intervalMs = Math.max(250, Math.round(this.config.checkIntervalSeconds * 1000));
    this.intervalTimer = setInterval(() => {
      this.triggerDueProcessing();
    }, intervalMs);
    (this.intervalTimer as unknown as { unref?: () => void }).unref?.();
    this.scheduleNextWakeup();
  }

  private scheduleNextWakeup(): void {
    if (this.wakeupTimer) {
      clearTimeout(this.wakeupTimer);
      this.wakeupTimer = null;
    }
    if (!this.running || this.shuttingDown) {
      return;
    }
    const pendingList = Object.values(this.state.pending);
    if (pendingList.length === 0) {
      return;
    }
    let earliestFireAtMs = Infinity;
    for (const item of pendingList) {
      if (item.fireAtMs < earliestFireAtMs) {
        earliestFireAtMs = item.fireAtMs;
      }
    }
    if (!Number.isFinite(earliestFireAtMs)) {
      return;
    }
    const delayMs = Math.max(10, earliestFireAtMs - this.now());
    this.wakeupTimer = setTimeout(() => {
      this.wakeupTimer = null;
      this.triggerDueProcessing();
    }, delayMs);
    (this.wakeupTimer as unknown as { unref?: () => void }).unref?.();
  }

  private handleConnection(socket: net.Socket): void {
    let byteBuffer: Buffer = Buffer.from("", "utf8");
    let closed = false;
    this.activeSockets.add(socket);
    socket.once("close", () => {
      closed = true;
      this.activeSockets.delete(socket);
    });

    const sendJson = (payload: unknown) => {
      if (closed || socket.destroyed) return;
      try {
        socket.write(`${JSON.stringify(payload)}\n`);
      } catch {
        // Ignore socket write errors on closed peer.
      }
    };

    const dispatchLine = (line: string) => {
      this.handleMessageLine(line)
        .then((reply) => sendJson(reply))
        .catch((err) => {
          sendJson({ ok: false, error: err instanceof Error ? err.message : String(err) });
        });
    };

    socket.on("data", (chunk: Buffer) => {
      if (closed) return;
      byteBuffer = byteBuffer.length === 0 ? chunk : Buffer.concat([byteBuffer, chunk]);
      if (byteBuffer.length > MAX_SOCKET_LINE_BYTES) {
        sendJson({ ok: false, error: "Payload exceeds maximum size" });
        closed = true;
        socket.end();
        return;
      }

      let newlineIdx = byteBuffer.indexOf(0x0a);
      while (newlineIdx !== -1) {
        const line = byteBuffer.subarray(0, newlineIdx).toString("utf8").trim();
        byteBuffer = byteBuffer.subarray(newlineIdx + 1);
        if (line.length > 0) {
          dispatchLine(line);
        }
        newlineIdx = byteBuffer.indexOf(0x0a);
      }
    });

    socket.on("end", () => {
      const rem = byteBuffer.toString("utf8").trim();
      if (rem.length > 0 && !closed) {
        byteBuffer = Buffer.from("", "utf8");
        dispatchLine(rem);
      }
    });

    socket.on("error", () => {
      closed = true;
    });
  }

  async handleMessageLine(rawLine: string): Promise<Record<string, unknown>> {
    let msg: unknown;
    try {
      msg = JSON.parse(rawLine);
    } catch {
      return { ok: false, error: "Invalid JSON" };
    }
    if (!isObjectRecord(msg) || typeof msg.event !== "string") {
      return { ok: false, error: "Missing event field" };
    }

    switch (msg.event) {
      case "ping":
        return { ok: true, pong: true, pid: process.pid };
      case "status":
        return this.buildStatusPayload();
      case "turn_start":
        return this.handleTurnStart(msg as unknown as TurnStartHookMessage);
      case "stop":
        return this.handleStopEvent(msg as unknown as StopHookMessage);
      default:
        return { ok: false, error: `Unknown event "${msg.event}"` };
    }
  }

  private buildStatusPayload(): Record<string, unknown> {
    const nowMs = this.now();
    const pending = this.getPending().map((item) => ({
      ...item,
      remainingSeconds: Math.max(0, Math.round((item.fireAtMs - nowMs) / 1000))
    }));
    return {
      ok: true,
      pid: process.pid,
      startedAtMs: this.stats.startedAtMs,
      dryRun: this.config.dryRun,
      socketPath: this.config.socketPath,
      checkIntervalSeconds: this.config.checkIntervalSeconds,
      minUserTurns: this.config.minUserTurns,
      rules: this.config.rules,
      stats: this.getStats(),
      pending
    };
  }

  private handleTurnStart(msg: TurnStartHookMessage): Record<string, unknown> {
    this.stats.turnStartsReceived += 1;
    const convId = typeof msg.conversationId === "string" ? msg.conversationId.trim() : "";
    const orcaId =
      typeof msg.orcaSessionId === "string" && msg.orcaSessionId.trim().length > 0
        ? msg.orcaSessionId.trim()
        : null;

    this.bumpTurnGeneration(convId, orcaId);

    const matchedKeys: string[] = [];
    for (const [key, item] of Object.entries(this.state.pending)) {
      if ((convId && key === convId) || (orcaId && item.orcaSessionId === orcaId)) {
        matchedKeys.push(key);
      }
    }

    if (matchedKeys.length > 0) {
      const removedItems: PendingTimerState[] = [];
      for (const key of matchedKeys) {
        const removed = this.state.pending[key];
        if (removed) {
          removedItems.push(removed);
          delete this.state.pending[key];
        }
      }
      const saved = this.trySaveStateNoRollback(`turn_start_cancel:${matchedKeys.join(",")}`);
      this.scheduleNextWakeup();
      this.stats.canceledCount += removedItems.length;
      for (const removed of removedItems) {
        this.appendEvent({
          event: "turn_start",
          decision: "canceled_by_new_turn",
          conversationId: removed.conversationId,
          orcaSessionId: removed.orcaSessionId,
          model: removed.model,
          contextTokens: removed.contextTokens,
          userTurns: removed.userTurns,
          ruleName: removed.ruleName,
          dryRun: this.config.dryRun
        });
      }
      this.emitStateChange();
      return {
        ok: true,
        canceled: true,
        conversationId: removedItems[0]?.conversationId,
        canceledCount: removedItems.length,
        persisted: saved
      };
    }

    this.emitStateChange();
    return { ok: true, canceled: false };
  }

  private async handleStopEvent(msg: StopHookMessage): Promise<Record<string, unknown>> {
    this.stats.stopsReceived += 1;
    const conversationId =
      typeof msg.conversationId === "string" ? msg.conversationId.trim() : "";
    const transcriptPath =
      typeof msg.transcriptPath === "string" ? msg.transcriptPath.trim() : "";

    if (!conversationId || !transcriptPath) {
      return { ok: false, error: "stop event requires conversationId and transcriptPath" };
    }

    const orcaSessionId =
      typeof msg.orcaSessionId === "string" && msg.orcaSessionId.trim().length > 0
        ? msg.orcaSessionId.trim()
        : null;
    const terminalHandle =
      typeof msg.terminalHandle === "string" && msg.terminalHandle.trim().length > 0
        ? msg.terminalHandle.trim()
        : null;
    const workspacePaths = Array.isArray(msg.workspacePaths)
      ? msg.workspacePaths.filter((p): p is string => typeof p === "string")
      : [];
    const cwd = typeof msg.cwd === "string" && msg.cwd.trim().length > 0 ? msg.cwd.trim() : null;
    const fullyIdle = Boolean(msg.fullyIdle);
    const terminationReason =
      typeof msg.terminationReason === "string" ? msg.terminationReason : null;

    const startGen = this.getTurnGeneration(conversationId, orcaSessionId);
    const transcript = await parseTranscript(transcriptPath);

    if (this.shuttingDown) {
      return { ok: false, error: "Daemon is shutting down" };
    }
    const postParseGen = this.getTurnGeneration(conversationId, orcaSessionId);
    if (postParseGen.convGen !== startGen.convGen || postParseGen.orcaGen !== startGen.orcaGen) {
      this.stats.skippedCount += 1;
      this.emitStateChange();
      return { ok: true, decision: "skipped", reason: "superseded_by_new_turn" };
    }

    const nowMs = this.now();
    const sessionState = this.state.sessions[conversationId] ?? null;
    const evaluation = evaluateTranscript(transcript, this.config, {
      fullyIdle,
      nowMs,
      orcaSessionId,
      workspacePaths,
      requireKnownWorkspace: !orcaSessionId,
      deferUnmatchedInclude: Boolean(orcaSessionId),
      sessionState
    });

    if (evaluation.action === "skip") {
      let persistFailed = false;
      if (this.state.pending[conversationId]) {
        delete this.state.pending[conversationId];
        const saved = this.trySaveStateNoRollback(`stop_skip_cancel:${conversationId}`);
        this.scheduleNextWakeup();
        if (!saved) {
          persistFailed = true;
        }
      }
      this.stats.skippedCount += 1;
      this.appendEvent({
        event: "stop",
        decision: "skipped",
        conversationId,
        orcaSessionId,
        model: transcript.lastPlanner?.model,
        contextTokens: transcript.lastPlanner?.contextTokens,
        userTurns: transcript.userTurns,
        ruleName: evaluation.matchedRule?.name,
        reason: evaluation.reason,
        detail: evaluation.detail,
        dryRun: this.config.dryRun
      });
      this.emitStateChange();
      if (persistFailed) {
        return { ok: false, error: "Failed to persist timer removal" };
      }
      return { ok: true, decision: "skipped", reason: evaluation.reason };
    }

    const lastPlanner = transcript.lastPlanner!;
    const pendingItem: PendingTimerState = {
      timerId: crypto.randomUUID(),
      conversationId,
      transcriptPath,
      orcaSessionId,
      terminalHandle,
      workspacePaths,
      cwd,
      fullyIdle,
      terminationReason,
      ruleName: evaluation.rule.name,
      model: lastPlanner.model,
      contextTokens: lastPlanner.contextTokens,
      userTurns: transcript.userTurns,
      lastPlannerStepIndex: lastPlanner.stepIndex,
      lastUserInputStepIndex: transcript.lastUserInputStepIndex,
      anchorMs: evaluation.anchorMs,
      fireAtMs: evaluation.fireAtMs,
      expiresAtMs: evaluation.expiresAtMs,
      scheduledAtMs: nowMs
    };

    const saved = this.commitStateMutation(conversationId, () => {
      this.state.pending[conversationId] = pendingItem;
    });
    if (!saved) {
      return { ok: false, error: "Failed to persist scheduled timer" };
    }
    this.scheduleNextWakeup();

    this.appendEvent({
      event: "stop",
      decision: "scheduled",
      conversationId,
      orcaSessionId,
      model: lastPlanner.model,
      contextTokens: lastPlanner.contextTokens,
      userTurns: transcript.userTurns,
      ruleName: evaluation.rule.name,
      fireAtMs: evaluation.fireAtMs,
      expiresAtMs: evaluation.expiresAtMs,
      dryRun: this.config.dryRun
    });
    this.emitStateChange();

    if (evaluation.action === "fire") {
      this.triggerDueProcessing();
    }

    return {
      ok: true,
      decision: "scheduled",
      fireAtMs: evaluation.fireAtMs,
      expiresAtMs: evaluation.expiresAtMs
    };
  }

  async processDueTimers(): Promise<void> {
    if (this.processingDue) {
      this.recheckRequested = true;
      return this.dueRunPromise ?? Promise.resolve();
    }
    this.processingDue = true;
    const runPromise = (async () => {
      try {
        do {
          this.recheckRequested = false;
          if (!this.running || this.shuttingDown) {
            break;
          }
          this.flushDirtyStateIfNeeded();
          const nowMs = this.now();
          const dueItems = Object.values(this.state.pending).filter(
            (item) => item.fireAtMs <= nowMs
          );
          for (const item of dueItems) {
            if (!this.running || this.shuttingDown) {
              break;
            }
            if (!this.isSamePending(item)) {
              continue;
            }
            await this.processSingleDueTimer(item);
          }
        } while (this.recheckRequested && this.running && !this.shuttingDown);
      } finally {
        this.processingDue = false;
        this.dueRunPromise = null;
        this.scheduleNextWakeup();
      }
    })();

    this.dueRunPromise = runPromise;
    return runPromise;
  }

  private async processSingleDueTimer(item: PendingTimerState): Promise<void> {
    const transcript = await parseTranscript(item.transcriptPath);
    if (!this.running || this.shuttingDown || !this.isSamePending(item)) {
      return;
    }

    if (!transcript.exists || !transcript.lastPlanner) {
      this.removePendingIfSameAndLogSkip(item, "transcript_missing_or_empty");
      return;
    }

    if (
      transcript.lastPlanner.stepIndex !== item.lastPlannerStepIndex ||
      transcript.lastUserInputStepIndex !== item.lastUserInputStepIndex
    ) {
      this.removePendingIfSameAndLogSkip(
        item,
        "transcript_advanced",
        `expected planner=${item.lastPlannerStepIndex}/user=${item.lastUserInputStepIndex}, found planner=${transcript.lastPlanner.stepIndex}/user=${transcript.lastUserInputStepIndex}`
      );
      return;
    }

    const preEvalNowMs = this.now();
    const sessionState = this.state.sessions[item.conversationId] ?? null;
    const initialEval = evaluateTranscript(transcript, this.config, {
      fullyIdle: item.fullyIdle,
      nowMs: preEvalNowMs,
      orcaSessionId: item.orcaSessionId,
      workspacePaths: item.workspacePaths,
      requireKnownWorkspace: !item.orcaSessionId,
      deferUnmatchedInclude: Boolean(item.orcaSessionId),
      sessionState
    });

    if (initialEval.action === "skip") {
      this.removePendingIfSameAndLogSkip(item, initialEval.reason, initialEval.detail);
      return;
    }

    if (initialEval.action === "schedule") {
      this.updatePendingScheduleIfSame(
        item,
        initialEval.rule.name,
        initialEval.fireAtMs,
        initialEval.expiresAtMs
      );
      return;
    }

    let sessionKind: "chat" | "terminal" = item.terminalHandle ? "terminal" : "chat";
    let terminalHandle: string | null = item.terminalHandle;
    let resolvedWorkspace: string | null = null;
    let resolvedRepo: string | null = null;

    if (item.orcaSessionId) {
      const orcaState = await this.orcaClient.getSessionState(item.orcaSessionId);
      if (!this.running || this.shuttingDown || !this.isSamePending(item)) {
        return;
      }

      if (!orcaState.found) {
        this.removePendingIfSameAndLogSkip(item, "session_not_found", orcaState.error);
        return;
      }

      if (orcaState.state !== "done") {
        this.removePendingIfSameAndLogSkip(
          item,
          "session_not_done",
          `orca state="${orcaState.state ?? "unknown"}"`
        );
        return;
      }

      resolvedWorkspace = orcaState.workspace;
      resolvedRepo = orcaState.repo;

      if (orcaState.kind === "terminal") {
        sessionKind = "terminal";
        terminalHandle = terminalHandle ?? orcaState.terminalHandle;
      } else if (orcaState.kind === "chat") {
        sessionKind = "chat";
      }
    } else if (!terminalHandle) {
      this.removePendingIfSameAndLogSkip(
        item,
        "missing_orca_session_id",
        "no ORCA_AGENT_SESSION_ID or ORCA_TERMINAL_HANDLE available"
      );
      return;
    }

    // Re-read transcript and re-evaluate against active config & clock after Orca CLI lookup.
    const latestTranscript = await parseTranscript(item.transcriptPath);
    if (!this.running || this.shuttingDown || !this.isSamePending(item)) {
      return;
    }

    if (!latestTranscript.exists || !latestTranscript.lastPlanner) {
      this.removePendingIfSameAndLogSkip(item, "transcript_missing_or_empty");
      return;
    }

    if (
      latestTranscript.lastPlanner.stepIndex !== item.lastPlannerStepIndex ||
      latestTranscript.lastUserInputStepIndex !== item.lastUserInputStepIndex
    ) {
      this.removePendingIfSameAndLogSkip(
        item,
        "transcript_advanced",
        `expected planner=${item.lastPlannerStepIndex}/user=${item.lastUserInputStepIndex}, found planner=${latestTranscript.lastPlanner.stepIndex}/user=${latestTranscript.lastUserInputStepIndex}`
      );
      return;
    }

    const execNowMs = this.now();
    const postLookupEval = evaluateTranscript(latestTranscript, this.config, {
      fullyIdle: item.fullyIdle,
      nowMs: execNowMs,
      orcaSessionId: item.orcaSessionId,
      workspace: resolvedWorkspace,
      repo: resolvedRepo,
      workspacePaths: item.workspacePaths,
      requireKnownWorkspace: true,
      deferUnmatchedInclude: false,
      sessionState: this.state.sessions[item.conversationId] ?? null
    });

    if (postLookupEval.action === "skip") {
      this.removePendingIfSameAndLogSkip(item, postLookupEval.reason, postLookupEval.detail);
      return;
    }

    if (postLookupEval.action === "schedule") {
      this.updatePendingScheduleIfSame(
        item,
        postLookupEval.rule.name,
        postLookupEval.fireAtMs,
        postLookupEval.expiresAtMs
      );
      return;
    }

    if (execNowMs > postLookupEval.expiresAtMs) {
      this.removePendingIfSameAndLogSkip(
        item,
        "stale_past_ttl",
        `execNowMs=${execNowMs} > expiresAtMs=${postLookupEval.expiresAtMs}`
      );
      return;
    }

    if (this.config.dryRun) {
      if (this.isSamePending(item)) {
        delete this.state.pending[item.conversationId];
      }
      this.state.sessions[item.conversationId] = {
        ...(this.state.sessions[item.conversationId] ?? sessionState),
        lastDryRunPlannerStepIndex: item.lastPlannerStepIndex,
        updatedAtMs: execNowMs
      };
      this.trySaveStateNoRollback(`dry_run:${item.conversationId}`);
      this.stats.dryRunCount += 1;
      this.appendEvent({
        event: "fire",
        decision: "dry_run_would_compact",
        conversationId: item.conversationId,
        orcaSessionId: item.orcaSessionId,
        model: item.model,
        contextTokens: item.contextTokens,
        userTurns: item.userTurns,
        ruleName: postLookupEval.rule.name,
        dryRun: true
      });
      this.log(
        "info",
        `[DRY-RUN] Would compact conv=${item.conversationId} orca=${item.orcaSessionId ?? "none"} model=${item.model} tokens=${item.contextTokens}`
      );
      this.onDryRunMatch?.({
        conversationId: item.conversationId,
        orcaSessionId: item.orcaSessionId,
        model: item.model,
        contextTokens: item.contextTokens,
        userTurns: item.userTurns,
        ruleName: postLookupEval.rule.name
      });
      this.emitStateChange();
      return;
    }

    const sendRes = await this.orcaClient.sendCompact({
      kind: sessionKind,
      orcaSessionId: item.orcaSessionId,
      terminalHandle
    });

    const afterSendNowMs = this.now();
    if (this.isSamePending(item)) {
      delete this.state.pending[item.conversationId];
    }
    if (sendRes.ok) {
      this.state.sessions[item.conversationId] = {
        ...(this.state.sessions[item.conversationId] ?? sessionState),
        lastCompactedPlannerStepIndex: item.lastPlannerStepIndex,
        lastCompactedUserTurnStepIndex: item.lastUserInputStepIndex,
        updatedAtMs: afterSendNowMs
      };
      this.trySaveStateNoRollback(`compacted:${item.conversationId}`);
      this.stats.compactedCount += 1;
      this.appendEvent({
        event: "fire",
        decision: "compacted",
        conversationId: item.conversationId,
        orcaSessionId: item.orcaSessionId,
        model: item.model,
        contextTokens: item.contextTokens,
        userTurns: item.userTurns,
        ruleName: postLookupEval.rule.name,
        dryRun: false
      });
      this.log(
        "info",
        `Compacted conv=${item.conversationId} orca=${item.orcaSessionId ?? "none"} model=${item.model} tokens=${item.contextTokens}`
      );
      this.onCompacted?.({
        conversationId: item.conversationId,
        orcaSessionId: item.orcaSessionId,
        model: item.model,
        contextTokens: item.contextTokens,
        userTurns: item.userTurns,
        ruleName: postLookupEval.rule.name
      });
    } else {
      this.trySaveStateNoRollback(`send_error:${item.conversationId}`);
      this.stats.errorCount += 1;
      this.appendEvent({
        event: "fire",
        decision: "error",
        conversationId: item.conversationId,
        orcaSessionId: item.orcaSessionId,
        model: item.model,
        contextTokens: item.contextTokens,
        userTurns: item.userTurns,
        ruleName: postLookupEval.rule.name,
        reason: "send_compact_failed",
        detail: sendRes.error,
        dryRun: false
      });
      this.log(
        "error",
        `Failed to compact conv=${item.conversationId}: ${sendRes.error ?? "unknown error"}`
      );
    }
    this.emitStateChange();
  }

  private updatePendingScheduleIfSame(
    item: PendingTimerState,
    ruleName: string,
    fireAtMs: number,
    expiresAtMs: number
  ): void {
    if (!this.isSamePending(item)) {
      return;
    }
    this.state.pending[item.conversationId] = {
      ...item,
      ruleName,
      fireAtMs,
      expiresAtMs
    };
    this.trySaveStateNoRollback(`reschedule:${item.conversationId}`);
    this.scheduleNextWakeup();
    this.emitStateChange();
  }

  private removePendingIfSameAndLogSkip(
    item: PendingTimerState,
    reason: string,
    detail?: string
  ): void {
    if (!this.isSamePending(item)) {
      return;
    }
    delete this.state.pending[item.conversationId];
    this.trySaveStateNoRollback(`skip:${item.conversationId}`);
    this.stats.skippedCount += 1;
    this.appendEvent({
      event: "fire",
      decision: "skipped",
      conversationId: item.conversationId,
      orcaSessionId: item.orcaSessionId,
      model: item.model,
      contextTokens: item.contextTokens,
      userTurns: item.userTurns,
      ruleName: item.ruleName,
      reason,
      detail,
      dryRun: this.config.dryRun
    });
    this.emitStateChange();
  }
}
