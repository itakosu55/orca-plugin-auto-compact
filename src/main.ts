import type { Disposable, OrcaWorkerApi } from "orca/worker";
import {
  resolveConfigFromSettings,
  type PluginSettingsInput,
  type ResolvedPluginConfig
} from "./config.ts";
import { AutoCompactDaemon, type CompactEventInfo } from "./daemon.ts";
import { inspectHookStatus, installHook, uninstallHook } from "./hooks-installer.ts";
import type { OrcaClient } from "./orca-client.ts";
import type { LifetimeStats, PluginStatusSnapshot } from "./protocol.ts";

const LIFETIME_STORAGE_KEY = "lifetimeStats";

function defaultLifetimeStats(): LifetimeStats {
  return {
    compactedCount: 0,
    dryRunCount: 0,
    lastCompactedAtMs: null,
    lastCompactedModel: null,
    lastCompactedTokens: null
  };
}

function parseLifetimeStats(raw: unknown): LifetimeStats {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaultLifetimeStats();
  }
  const obj = raw as Record<string, unknown>;
  return {
    compactedCount:
      typeof obj.compactedCount === "number" && Number.isFinite(obj.compactedCount)
        ? obj.compactedCount
        : 0,
    dryRunCount:
      typeof obj.dryRunCount === "number" && Number.isFinite(obj.dryRunCount)
        ? obj.dryRunCount
        : 0,
    lastCompactedAtMs:
      typeof obj.lastCompactedAtMs === "number" && Number.isFinite(obj.lastCompactedAtMs)
        ? obj.lastCompactedAtMs
        : null,
    lastCompactedModel:
      typeof obj.lastCompactedModel === "string" ? obj.lastCompactedModel : null,
    lastCompactedTokens:
      typeof obj.lastCompactedTokens === "number" && Number.isFinite(obj.lastCompactedTokens)
        ? obj.lastCompactedTokens
        : null
  };
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) {
    return `${Math.round(tokens / 1000)}k`;
  }
  return String(tokens);
}

class AutoCompactWorkerController {
  private readonly orca: OrcaWorkerApi;
  private readonly disposables: Disposable[] = [];
  private readonly orcaClientOverride?: OrcaClient;
  private readonly now: () => number;
  private daemon: AutoCompactDaemon | null = null;
  private resolved: ResolvedPluginConfig;
  private daemonError: string | null = null;
  private hookActionMessage: string | null = null;
  private lifetimeStats: LifetimeStats = defaultLifetimeStats();
  private statusTicker: ReturnType<typeof setInterval> | null = null;
  private shuttingDown = false;
  private reloadQueue: Promise<void> = Promise.resolve();

  constructor(
    orca: OrcaWorkerApi,
    options: { orcaClient?: OrcaClient; now?: () => number } = {}
  ) {
    this.orca = orca;
    this.orcaClientOverride = options.orcaClient;
    this.now = options.now ?? (() => Date.now());
    this.resolved = resolveConfigFromSettings({});
  }

  async start(): Promise<void> {
    this.shuttingDown = false;
    await this.loadLifetimeStats();
    const settings = await this.readSettingsSafe();
    this.resolved = resolveConfigFromSettings(settings);
    await this.ensureDaemonForConfig(this.resolved);

    if (this.resolved.autoManageHook) {
      this.ensureHookInstalledSilently();
    }

    this.registerHandlers();
    this.startStatusTicker();
    await this.syncStatusBar();
  }

  async stop(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;

    if (this.statusTicker) {
      clearInterval(this.statusTicker);
      this.statusTicker = null;
    }

    while (this.disposables.length > 0) {
      try {
        this.disposables.pop()?.dispose();
      } catch {
        // Ignore disposal errors during shutdown.
      }
    }

    await Promise.race([
      this.reloadQueue,
      new Promise<void>((resolve) => setTimeout(resolve, 1000))
    ]);

    if (this.resolved.autoManageHook) {
      try {
        const status = inspectHookStatus({
          socketPath: this.resolved.config.socketPath,
          backupDir: this.resolved.config.stateDir
        });
        if (status.status === "installed") {
          uninstallHook({ backupDir: this.resolved.config.stateDir });
        }
      } catch (err) {
        this.safeLog(`Auto-uninstall hook failed on deactivate: ${String(err)}`);
      }
    }

    if (this.daemon) {
      const active = this.daemon;
      this.daemon = null;
      const stopPromise = active.stop().catch((err) => {
        this.safeLog(`Daemon stop error: ${String(err)}`);
      });
      await Promise.race([
        stopPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 1500))
      ]);
    }
  }

  private safeLog(message: string): void {
    try {
      this.orca.log(message);
    } catch {
      // Ignore logging errors during shutdown.
    }
  }

  private async readSettingsSafe(): Promise<PluginSettingsInput> {
    if (this.shuttingDown) {
      return {};
    }
    try {
      const res = await this.orca.host.call("settings.get");
      return (res.settings ?? {}) as PluginSettingsInput;
    } catch (err) {
      this.safeLog(`Failed to read settings: ${String(err)}`);
      return {};
    }
  }

  private async loadLifetimeStats(): Promise<void> {
    try {
      const raw = await this.orca.storage.get(LIFETIME_STORAGE_KEY);
      this.lifetimeStats = parseLifetimeStats(raw);
    } catch {
      this.lifetimeStats = defaultLifetimeStats();
    }
  }

  private persistLifetimeStats(): void {
    if (this.shuttingDown) {
      return;
    }
    const snapshot = { ...this.lifetimeStats };
    void this.orca.storage.set(LIFETIME_STORAGE_KEY, snapshot).catch(() => {
      // Ignore unavailable errors during shutdown.
    });
  }

  private async ensureDaemonForConfig(next: ResolvedPluginConfig): Promise<void> {
    const prev = this.daemon;
    if (
      prev &&
      prev.getConfig().socketPath === next.config.socketPath &&
      prev.getConfig().statePath === next.config.statePath
    ) {
      prev.updateConfig(next.config);
      if (!prev.isRunning()) {
        await this.startDaemonInstance(prev);
      }
      return;
    }

    if (prev) {
      this.daemon = null;
      await prev.stop();
    }

    if (this.shuttingDown) {
      return;
    }

    const daemon = new AutoCompactDaemon({
      config: next.config,
      orcaClient: this.orcaClientOverride,
      now: this.now,
      logger: (level, msg) => {
        this.safeLog(`[${level}] ${msg}`);
      },
      onStateChange: () => {
        if (!this.shuttingDown) {
          void this.syncUi().catch(() => {});
        }
      },
      onCompacted: (info) => {
        this.handleCompacted(info);
      },
      onDryRunMatch: () => {
        this.lifetimeStats.dryRunCount += 1;
        this.persistLifetimeStats();
      }
    });

    this.daemon = daemon;
    await this.startDaemonInstance(daemon);
  }

  private async startDaemonInstance(daemon: AutoCompactDaemon): Promise<void> {
    try {
      await daemon.start();
      this.daemonError = null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.daemonError = message;
      this.safeLog(`Failed to start AutoCompactDaemon: ${message}`);
    }
  }

  private handleCompacted(info: CompactEventInfo): void {
    this.lifetimeStats.compactedCount += 1;
    this.lifetimeStats.lastCompactedAtMs = this.now();
    this.lifetimeStats.lastCompactedModel = info.model;
    this.lifetimeStats.lastCompactedTokens = info.contextTokens;
    this.persistLifetimeStats();

    if (this.shuttingDown || !this.resolved.notifyOnCompact) {
      return;
    }

    void this.orca.host
      .call("notifications.show", {
        title: "Auto Compact",
        body: `Compacted ${info.model} (${formatCompactTokens(info.contextTokens)} tokens)`
      })
      .catch(() => {
        // Ignore unavailable or permission rejections.
      });
  }

  private ensureHookInstalledSilently(): void {
    try {
      const current = inspectHookStatus({
        socketPath: this.resolved.config.socketPath,
        backupDir: this.resolved.config.stateDir
      });
      if (current.status !== "installed") {
        const res = installHook({
          socketPath: this.resolved.config.socketPath,
          backupDir: this.resolved.config.stateDir
        });
        this.hookActionMessage = `Auto-installed hook at ${res.hooksPath}`;
      }
    } catch (err) {
      this.hookActionMessage = `Auto-install hook failed: ${err instanceof Error ? err.message : String(err)}`;
      this.safeLog(this.hookActionMessage);
    }
  }

  private enqueueReload(forceHookCheck = false): Promise<void> {
    this.reloadQueue = this.reloadQueue
      .then(async () => {
        if (this.shuttingDown) {
          return;
        }
        const prevAutoManage = this.resolved.autoManageHook;
        const settings = await this.readSettingsSafe();
        if (this.shuttingDown) {
          return;
        }
        this.resolved = resolveConfigFromSettings(settings);
        await this.ensureDaemonForConfig(this.resolved);
        if (this.shuttingDown) {
          return;
        }
        if (
          this.resolved.autoManageHook &&
          (forceHookCheck || !prevAutoManage)
        ) {
          this.ensureHookInstalledSilently();
        }
        await this.syncUi();
      })
      .catch((err) => {
        this.safeLog(`Settings reload error: ${String(err)}`);
      });
    return this.reloadQueue;
  }

  private registerHandlers(): void {
    if (typeof this.orca.settings?.onDidChange === "function") {
      this.disposables.push(
        this.orca.settings.onDidChange(() => {
          void this.enqueueReload();
        })
      );
    }

    this.disposables.push(
      this.orca.panels.handle("status", async () => {
        return this.buildStatusSnapshot();
      }),
      this.orca.panels.handle("refresh", async () => {
        await this.enqueueReload(true);
        return this.buildStatusSnapshot();
      }),
      this.orca.panels.handle("toggleDryRun", async () => {
        await this.toggleDryRunSetting();
        return this.buildStatusSnapshot();
      }),
      this.orca.panels.handle("installHook", async () => {
        this.performInstallHook();
        await this.syncUi();
        return this.buildStatusSnapshot();
      }),
      this.orca.panels.handle("uninstallHook", async () => {
        this.performUninstallHook();
        await this.syncUi();
        return this.buildStatusSnapshot();
      })
    );

    this.disposables.push(
      this.orca.commands.register("auto-compact.openPanel", () => {
        const snap = this.buildStatusSnapshot();
        const mode = snap.dryRun ? "DRY-RUN" : "LIVE";
        return `Auto Compact (${mode}) • pending=${snap.pending.length} • hook=${snap.hookStatus.status}. Open the Auto Compact panel in the right sidebar for full controls.`;
      }),
      this.orca.commands.register("auto-compact.toggleDryRun", async () => {
        const nextDryRun = await this.toggleDryRunSetting();
        return `Auto Compact mode switched to ${nextDryRun ? "DRY-RUN" : "LIVE"}`;
      }),
      this.orca.commands.register("auto-compact.installHook", async () => {
        const message = this.performInstallHook();
        await this.syncUi();
        return message;
      }),
      this.orca.commands.register("auto-compact.uninstallHook", async () => {
        const message = this.performUninstallHook();
        await this.syncUi();
        return message;
      })
    );
  }

  private async toggleDryRunSetting(): Promise<boolean> {
    const nextDryRun = !this.resolved.config.dryRun;
    await this.orca.host.call("settings.set", {
      key: "dryRun",
      value: nextDryRun
    });
    await this.enqueueReload();
    return this.resolved.config.dryRun;
  }

  private performInstallHook(): string {
    try {
      const res = installHook({
        socketPath: this.resolved.config.socketPath,
        backupDir: this.resolved.config.stateDir
      });
      this.hookActionMessage = res.backupPath
        ? `Installed hook into ${res.hooksPath} (backup: ${res.backupPath})`
        : `Installed hook into ${res.hooksPath}`;
    } catch (err) {
      this.hookActionMessage = `Failed to install hook: ${err instanceof Error ? err.message : String(err)}`;
    }
    return this.hookActionMessage;
  }

  private performUninstallHook(): string {
    try {
      const res = uninstallHook({
        backupDir: this.resolved.config.stateDir
      });
      this.hookActionMessage = res.removed
        ? `Removed auto-compact from ${res.hooksPath}${res.backupPath ? ` (backup: ${res.backupPath})` : ""}`
        : `No auto-compact entry found in ${res.hooksPath}`;
    } catch (err) {
      this.hookActionMessage = `Failed to uninstall hook: ${err instanceof Error ? err.message : String(err)}`;
    }
    return this.hookActionMessage;
  }

  buildStatusSnapshot(): PluginStatusSnapshot {
    const cfg = this.resolved.config;
    const nowMs = this.now();
    const hookStatus = inspectHookStatus({
      socketPath: cfg.socketPath,
      backupDir: cfg.stateDir
    });
    const pending = (this.daemon?.getPending() ?? []).map((item) => ({
      conversationId: item.conversationId,
      orcaSessionId: item.orcaSessionId,
      model: item.model,
      ruleName: item.ruleName,
      contextTokens: item.contextTokens,
      userTurns: item.userTurns,
      anchorMs: item.anchorMs,
      fireAtMs: item.fireAtMs,
      expiresAtMs: item.expiresAtMs,
      remainingSeconds: Math.max(0, Math.round((item.fireAtMs - nowMs) / 1000))
    }));
    const stats = this.daemon?.getStats() ?? {
      startedAtMs: nowMs,
      stopsReceived: 0,
      turnStartsReceived: 0,
      compactedCount: 0,
      dryRunCount: 0,
      skippedCount: 0,
      canceledCount: 0,
      errorCount: 0
    };

    return {
      running: Boolean(this.daemon?.isRunning()),
      dryRun: cfg.dryRun,
      autoManageHook: this.resolved.autoManageHook,
      notifyOnCompact: this.resolved.notifyOnCompact,
      minUserTurns: cfg.minUserTurns,
      configError: this.resolved.configError,
      daemonError: this.daemonError,
      hookActionMessage: this.hookActionMessage,
      hookStatus,
      paths: {
        stateDir: cfg.stateDir,
        socketPath: cfg.socketPath,
        statePath: cfg.statePath,
        eventsLogPath: cfg.eventsLogPath,
        orcaCliCommand: cfg.orcaCliCommand
      },
      stats,
      lifetimeStats: { ...this.lifetimeStats },
      pending,
      recentEvents: this.daemon?.getRecentEvents(30) ?? [],
      rules: cfg.rules.map((r) => ({ ...r })),
      updatedAtMs: nowMs
    };
  }

  private async syncUi(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    const snapshot = this.buildStatusSnapshot();
    try {
      this.orca.panels.post("status.changed", snapshot);
    } catch {
      // Ignore post errors during shutdown or when no panel is open.
    }
    await this.syncStatusBar(snapshot);
  }

  private async syncStatusBar(snapshot?: PluginStatusSnapshot): Promise<void> {
    if (this.shuttingDown || !this.orca.host.has("statusBar.update")) {
      return;
    }
    const snap = snapshot ?? this.buildStatusSnapshot();
    const modeLabel = snap.dryRun ? "DRY-RUN" : "LIVE";
    const pendingLabel = snap.pending.length > 0 ? ` (${snap.pending.length})` : "";
    const hasError = Boolean(snap.configError || snap.daemonError);
    const hookReady = snap.hookStatus.status === "installed";

    let text = `Compact: ${modeLabel}${pendingLabel}`;
    let tone: "neutral" | "accent" | "success" | "warning" | "danger" = snap.dryRun
      ? "neutral"
      : "success";

    if (hasError) {
      text = `Compact: ERR`;
      tone = "danger";
    } else if (!hookReady) {
      text = `Compact: ${modeLabel}${pendingLabel} (No Hook)`;
      tone = "warning";
    }

    const tooltip = [
      `Auto Compact: ${modeLabel}`,
      `Running: ${snap.running ? "yes" : "no"}`,
      `Pending: ${snap.pending.length}`,
      `Hook: ${snap.hookStatus.status}`,
      hasError ? `Error: ${snap.daemonError ?? snap.configError}` : null
    ]
      .filter(Boolean)
      .join(" | ");

    try {
      await this.orca.host.call("statusBar.update", {
        id: "status",
        text,
        icon: "zap",
        tone,
        tooltip
      });
    } catch {
      // Ignore unavailable or desktop-only errors during shutdown or headless test runs.
    }
  }

  private startStatusTicker(): void {
    if (this.statusTicker) {
      clearInterval(this.statusTicker);
    }
    this.statusTicker = setInterval(() => {
      if (this.shuttingDown) return;
      if ((this.daemon?.getPending().length ?? 0) > 0) {
        void this.syncUi();
      }
    }, 30_000);
    (this.statusTicker as unknown as { unref?: () => void }).unref?.();
  }
}

let activeController: AutoCompactWorkerController | null = null;

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeController) {
    await activeController.stop();
    activeController = null;
  }
  const controller = new AutoCompactWorkerController(orca);
  activeController = controller;
  await controller.start();
}

export async function deactivate(): Promise<void> {
  const controller = activeController;
  activeController = null;
  if (controller) {
    await controller.stop();
  }
}

export { AutoCompactWorkerController };
