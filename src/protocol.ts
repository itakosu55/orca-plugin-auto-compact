import type { LanguageSetting, SupportedLocale } from "./i18n.ts";

export interface RuleConfig {
  name: string;
  modelPattern: string;
  minContextTokens: number;
  idleMinutes: number;
  maxIdleMinutes: number;
}

export interface DaemonStats {
  startedAtMs: number;
  stopsReceived: number;
  turnStartsReceived: number;
  compactedCount: number;
  dryRunCount: number;
  skippedCount: number;
  canceledCount: number;
  errorCount: number;
}

export interface LifetimeStats {
  compactedCount: number;
  dryRunCount: number;
  lastCompactedAtMs: number | null;
  lastCompactedModel: string | null;
  lastCompactedTokens: number | null;
}

export interface PendingTimerSnapshot {
  conversationId: string;
  orcaSessionId: string | null;
  model: string;
  ruleName: string;
  contextTokens: number;
  userTurns: number;
  anchorMs: number;
  fireAtMs: number;
  expiresAtMs: number;
  remainingSeconds: number;
}

export interface EventLogRecord {
  ts: string;
  tsMs: number;
  event: string;
  decision: string;
  conversationId?: string;
  orcaSessionId?: string | null;
  model?: string;
  contextTokens?: number;
  userTurns?: number;
  ruleName?: string;
  reason?: string;
  detail?: string;
  dryRun?: boolean;
  fireAtMs?: number;
  expiresAtMs?: number;
}

export type HookInstallState = "installed" | "pointing_elsewhere" | "not_installed";

export interface HookStatusInfo {
  status: HookInstallState;
  hooksPath: string;
  currentCommand: string | null;
  expectedCommand: string;
  reason: string;
}

export interface PluginStatusSnapshot {
  running: boolean;
  dryRun: boolean;
  language: LanguageSetting;
  locale: SupportedLocale;
  autoManageHook: boolean;
  notifyOnCompact: boolean;
  minUserTurns: number;
  configError: string | null;
  daemonError: string | null;
  hookActionMessage: string | null;
  hookStatus: HookStatusInfo;
  paths: {
    stateDir: string;
    socketPath: string;
    statePath: string;
    eventsLogPath: string;
    orcaCliCommand: string;
  };
  stats: DaemonStats;
  lifetimeStats: LifetimeStats;
  pending: PendingTimerSnapshot[];
  recentEvents: EventLogRecord[];
  rules: RuleConfig[];
  updatedAtMs: number;
}

declare module "orca" {
  interface PluginRequests {
    status: { input: { uiLocale?: string } | null | undefined; output: PluginStatusSnapshot };
    toggleDryRun: { output: PluginStatusSnapshot };
    installHook: { output: PluginStatusSnapshot };
    uninstallHook: { output: PluginStatusSnapshot };
    refresh: { input: { uiLocale?: string } | null | undefined; output: PluginStatusSnapshot };
  }
  interface PluginPanelEvents {
    "status.changed": PluginStatusSnapshot;
  }
}
