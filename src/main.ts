import type { Disposable, OrcaWorkerApi } from "orca/worker";
import {
  resolveConfigFromSettings,
  type PluginSettingsInput,
  type ResolvedPluginConfig
} from "./config.ts";
import { AutoCompactDaemon, type CompactEventInfo } from "./daemon.ts";
import { inspectHookStatus, installHook, uninstallHook } from "./hooks-installer.ts";
import {
  formatHookBadgeLabel,
  getMessages,
  localizeHookReason,
  resolveLocale,
  UI_LOCALE_STORAGE_KEY,
  type SupportedLocale
} from "./i18n.ts";
import type { OrcaClient } from "./orca-client.ts";
import type { LifetimeStats, PluginStatusSnapshot } from "./protocol.ts";

const LIFETIME_STORAGE_KEY = "lifetimeStats";

type HookActionState =
  | { kind: "auto_installed"; hooksPath: string }
  | { kind: "auto_install_failed"; error: string }
  | { kind: "installed"; hooksPath: string; backupPath: string | null }
  | { kind: "install_failed"; error: string }
  | { kind: "uninstalled"; hooksPath: string; backupPath: string | null }
  | { kind: "uninstall_not_found"; hooksPath: string }
  | { kind: "uninstall_failed"; error: string };

function formatHookActionState(locale: SupportedLocale, state: HookActionState | null): string | null {
  if (!state) {
    return null;
  }
  const m = getMessages(locale);
  switch (state.kind) {
    case "auto_installed":
      return m.hookActionAutoInstalled(state.hooksPath);
    case "auto_install_failed":
      return m.hookActionAutoInstallFailed(state.error);
    case "installed":
      return m.hookActionInstalled(state.hooksPath, state.backupPath);
    case "install_failed":
      return m.hookActionInstallFailed(state.error);
    case "uninstalled":
      return m.hookActionUninstalled(state.hooksPath, state.backupPath);
    case "uninstall_not_found":
      return m.hookActionUninstallNotFound(state.hooksPath);
    case "uninstall_failed":
      return m.hookActionUninstallFailed(state.error);
  }
}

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

function extractUiLocaleFromInput(input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const raw = (input as Record<string, unknown>).uiLocale;
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toStrictJsonValue(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : toStrictJsonValue(item)));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) {
        const sanitized = toStrictJsonValue(entry);
        if (sanitized !== undefined) {
          out[key] = sanitized;
        }
      }
    }
    return out;
  }
  return undefined;
}

class AutoCompactWorkerController {
  private readonly orca: OrcaWorkerApi;
  private readonly disposables: Disposable[] = [];
  private readonly orcaClientOverride?: OrcaClient;
  private readonly now: () => number;
  private daemon: AutoCompactDaemon | null = null;
  private resolved: ResolvedPluginConfig;
  private daemonError: string | null = null;
  private hookActionState: HookActionState | null = null;
  private syncedUiLocale: string | null = null;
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
    await Promise.all([this.loadLifetimeStats(), this.loadUiLocaleFromStorage()]);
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

  private getActiveLocale(): SupportedLocale {
    return resolveLocale(this.resolved.language, {
      uiLocale: this.syncedUiLocale,
      env: process.env
    });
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

  private async loadUiLocaleFromStorage(): Promise<void> {
    try {
      const raw = await this.orca.storage.get(UI_LOCALE_STORAGE_KEY);
      if (typeof raw === "string" && raw.trim().length > 0) {
        this.syncedUiLocale = raw.trim();
      }
    } catch {
      // Ignore storage read errors on startup.
    }
  }

  private async reloadUiLocaleFromStorage(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    try {
      const raw = await this.orca.storage.get(UI_LOCALE_STORAGE_KEY);
      const next = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
      if (next !== this.syncedUiLocale) {
        this.syncedUiLocale = next;
        await this.syncUi();
      }
    } catch {
      // Ignore unavailable errors during shutdown.
    }
  }

  private async acceptUiLocaleFromRequest(input: unknown): Promise<void> {
    const uiLocale = extractUiLocaleFromInput(input);
    if (!uiLocale || uiLocale === this.syncedUiLocale) {
      return;
    }
    this.syncedUiLocale = uiLocale;
    if (!this.shuttingDown) {
      void this.orca.storage.set(UI_LOCALE_STORAGE_KEY, uiLocale).catch(() => {});
      await this.syncStatusBar();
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

    const m = getMessages(this.getActiveLocale());
    void this.orca.host
      .call("notifications.show", {
        title: m.pluginName,
        body: m.notificationCompactedBody(info.model, formatCompactTokens(info.contextTokens))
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
        this.hookActionState = { kind: "auto_installed", hooksPath: res.hooksPath };
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.hookActionState = { kind: "auto_install_failed", error };
      this.safeLog(`Auto-install hook failed: ${error}`);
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

    if (typeof this.orca.storage?.onDidChange === "function") {
      this.disposables.push(
        this.orca.storage.onDidChange((change) => {
          if (change.key === UI_LOCALE_STORAGE_KEY) {
            void this.reloadUiLocaleFromStorage();
          }
        })
      );
    }

    this.disposables.push(
      this.orca.panels.handle("status", async (input) => {
        await this.acceptUiLocaleFromRequest(input);
        return this.buildStatusSnapshot();
      }),
      this.orca.panels.handle("refresh", async (input) => {
        await this.acceptUiLocaleFromRequest(input);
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
        const m = getMessages(snap.locale);
        const mode = snap.dryRun ? m.modeDryRun : m.modeLive;
        const hookLabel = formatHookBadgeLabel(snap.locale, snap.hookStatus.status);
        return m.commandOpenPanel(mode, snap.pending.length, hookLabel);
      }),
      this.orca.commands.register("auto-compact.toggleDryRun", async () => {
        const nextDryRun = await this.toggleDryRunSetting();
        const m = getMessages(this.getActiveLocale());
        const mode = nextDryRun ? m.modeDryRun : m.modeLive;
        return m.commandToggleDryRun(mode);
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
      this.hookActionState = {
        kind: "installed",
        hooksPath: res.hooksPath,
        backupPath: res.backupPath
      };
    } catch (err) {
      this.hookActionState = {
        kind: "install_failed",
        error: err instanceof Error ? err.message : String(err)
      };
    }
    return formatHookActionState(this.getActiveLocale(), this.hookActionState) ?? "";
  }

  private performUninstallHook(): string {
    try {
      const res = uninstallHook({
        backupDir: this.resolved.config.stateDir
      });
      this.hookActionState = res.removed
        ? { kind: "uninstalled", hooksPath: res.hooksPath, backupPath: res.backupPath }
        : { kind: "uninstall_not_found", hooksPath: res.hooksPath };
    } catch (err) {
      this.hookActionState = {
        kind: "uninstall_failed",
        error: err instanceof Error ? err.message : String(err)
      };
    }
    return formatHookActionState(this.getActiveLocale(), this.hookActionState) ?? "";
  }

  buildStatusSnapshot(): PluginStatusSnapshot {
    const cfg = this.resolved.config;
    const nowMs = this.now();
    const locale = this.getActiveLocale();
    const rawHookStatus = inspectHookStatus({
      socketPath: cfg.socketPath,
      backupDir: cfg.stateDir
    });
    const hookStatus = {
      ...rawHookStatus,
      reason: localizeHookReason(locale, rawHookStatus)
    };
    const pending = (this.daemon?.getPending() ?? []).map((item) => ({
      conversationId: item.conversationId,
      orcaSessionId: item.orcaSessionId ?? null,
      model: item.model,
      ruleName: item.ruleName,
      contextTokens: item.contextTokens,
      userTurns: item.userTurns,
      anchorMs: item.anchorMs,
      fireAtMs: item.fireAtMs,
      expiresAtMs: item.expiresAtMs,
      remainingSeconds: Number.isFinite(item.fireAtMs)
        ? Math.max(0, Math.round((item.fireAtMs - nowMs) / 1000))
        : 0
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

    return toStrictJsonValue({
      running: Boolean(this.daemon?.isRunning()),
      dryRun: cfg.dryRun,
      language: this.resolved.language,
      locale,
      autoManageHook: this.resolved.autoManageHook,
      notifyOnCompact: this.resolved.notifyOnCompact,
      minUserTurns: cfg.minUserTurns,
      configError: this.resolved.configError,
      daemonError: this.daemonError,
      hookActionMessage: formatHookActionState(locale, this.hookActionState),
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
    }) as PluginStatusSnapshot;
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
    const m = getMessages(snap.locale);
    const modeLabel = snap.dryRun ? m.modeDryRun : m.modeLive;
    const hasError = Boolean(snap.configError || snap.daemonError);
    const hookReady = snap.hookStatus.status === "installed";
    const hookLabel = formatHookBadgeLabel(snap.locale, snap.hookStatus.status);

    let text = m.statusBarText(modeLabel, snap.pending.length, hookReady);
    let tone: "neutral" | "accent" | "success" | "warning" | "danger" = snap.dryRun
      ? "neutral"
      : "success";

    if (hasError) {
      text = m.statusBarError;
      tone = "danger";
    } else if (!hookReady) {
      tone = "warning";
    }

    const tooltip = m.statusBarTooltip({
      mode: modeLabel,
      running: snap.running,
      pendingCount: snap.pending.length,
      hookLabel,
      error: hasError ? (snap.daemonError ?? snap.configError) : null
    });

    try {
      await this.orca.host.call("statusBar.update", {
        id: "status",
        text,
        icon: "collapse",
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
