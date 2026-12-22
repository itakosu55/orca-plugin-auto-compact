import type { HookStatusInfo } from "./protocol.ts";

export type SupportedLocale = "en" | "ja";
export type LanguageSetting = "auto" | SupportedLocale;

export const UI_LOCALE_STORAGE_KEY = "uiLocale";

export function normalizeLanguageSetting(value: unknown): LanguageSetting {
  if (typeof value !== "string") {
    return "auto";
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "en" || normalized === "ja" || normalized === "auto") {
    return normalized;
  }
  return "auto";
}

export function normalizeLocaleTag(raw: unknown): SupportedLocale | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (/^ja(?:$|[-_.@])/i.test(trimmed)) {
    return "ja";
  }
  return "en";
}

export function resolveLocaleFromEnv(
  env: Record<string, string | undefined> = process.env
): SupportedLocale {
  const candidates = [env.LC_ALL, env.LC_MESSAGES, env.LANG];
  for (const candidate of candidates) {
    const normalized = normalizeLocaleTag(candidate);
    if (normalized) {
      return normalized;
    }
  }
  return "en";
}

export function resolveLocale(
  languageSetting: unknown,
  options: {
    uiLocale?: unknown;
    env?: Record<string, string | undefined>;
  } = {}
): SupportedLocale {
  const setting = normalizeLanguageSetting(languageSetting);
  if (setting === "en" || setting === "ja") {
    return setting;
  }

  const ui = normalizeLocaleTag(options.uiLocale);
  if (ui) {
    return ui;
  }

  if (options.env) {
    return resolveLocaleFromEnv(options.env);
  }

  return "en";
}

export interface Messages {
  pluginName: string;
  loadingStatusLabel: string;
  connectingWorker: string;
  modeDryRun: string;
  modeLive: string;
  refreshLabel: string;
  refreshTooltip: string;
  workerRequestFailed: string;
  configurationWarning: string;
  daemonError: string;
  engineModeTitle: string;
  engineModeDryRunDesc: string;
  engineModeLiveDesc: string;
  socketActive: string;
  socketStopped: string;
  minTurns: (count: number) => string;
  switchToLive: string;
  switchToDryRun: string;
  hookCardTitle: string;
  hookInstalled: string;
  hookPointingElsewhere: string;
  hookNotInstalled: string;
  autoManageOn: string;
  autoManageOff: string;
  installHook: string;
  uninstallHook: string;
  hookReasonInstalled: string;
  hookReasonNotInstalled: (hooksPath: string) => string;
  hookReasonFileNotFound: (hooksPath: string) => string;
  hookReasonPointingDifferent: (hooksPath: string) => string;
  hookReasonIncomplete: (hooksPath: string) => string;
  statisticsTitle: string;
  statisticsLabel: string;
  stopsReceived: string;
  turnStarts: string;
  compacted: string;
  dryRunMatches: string;
  skipped: string;
  canceled: string;
  errors: string;
  counterWithLifetime: (current: number, lifetime: number) => string;
  pendingTimersTitle: (count: number) => string;
  noPendingTimers: string;
  noPendingTimersDesc: string;
  pendingTimersTableLabel: string;
  colModel: string;
  colTokens: string;
  colTurns: string;
  colFiresIn: string;
  durationDue: string;
  durationSeconds: (secs: number) => string;
  durationMinutes: (mins: number) => string;
  durationMinutesSeconds: (mins: number, secs: number) => string;
  recentEventsTitle: (count: number) => string;
  noRecentEvents: string;
  noRecentEventsDesc: string;
  recentEventsListLabel: string;
  convPrefix: (shortId: string) => string;
  pathsAndRulesTitle: string;
  resolvedPathsLabel: string;
  pathStateDir: string;
  pathSocket: string;
  pathHooksFile: string;
  pathOrcaCli: string;
  activeRulesLabel: string;
  colRule: string;
  colPattern: string;
  colMinTokens: string;
  colIdleTtl: string;
  ruleWindow: (idleMinutes: number, maxIdleMinutes: number) => string;
  decisions: Record<string, string>;
  reasons: Record<string, string>;
  statusBarError: string;
  statusBarText: (mode: string, pendingCount: number, hookReady: boolean) => string;
  statusBarTooltip: (opts: {
    mode: string;
    running: boolean;
    pendingCount: number;
    hookLabel: string;
    error: string | null;
  }) => string;
  notificationCompactedBody: (model: string, tokensLabel: string) => string;
  commandOpenPanel: (mode: string, pendingCount: number, hookLabel: string) => string;
  commandToggleDryRun: (mode: string) => string;
  hookActionAutoInstalled: (hooksPath: string) => string;
  hookActionAutoInstallFailed: (error: string) => string;
  hookActionInstalled: (hooksPath: string, backupPath: string | null) => string;
  hookActionInstallFailed: (error: string) => string;
  hookActionUninstalled: (hooksPath: string, backupPath: string | null) => string;
  hookActionUninstallNotFound: (hooksPath: string) => string;
  hookActionUninstallFailed: (error: string) => string;
}

const enMessages: Messages = {
  pluginName: "Auto Compact",
  loadingStatusLabel: "Loading Auto Compact status",
  connectingWorker: "Connecting to Auto Compact worker...",
  modeDryRun: "DRY-RUN",
  modeLive: "LIVE",
  refreshLabel: "Refresh",
  refreshTooltip: "Reload settings and refresh status",
  workerRequestFailed: "Worker Request Failed",
  configurationWarning: "Configuration Warning",
  daemonError: "Daemon Error",
  engineModeTitle: "Engine Mode",
  engineModeDryRunDesc:
    "Dry-run evaluates idle sessions and logs matches without sending /compact.",
  engineModeLiveDesc:
    "Live mode sends /compact to idle sessions that meet token, turn, and TTL rules.",
  socketActive: "Socket Active",
  socketStopped: "Socket Stopped",
  minTurns: (count) => `Min turns: ${count}`,
  switchToLive: "Switch to Live",
  switchToDryRun: "Switch to Dry-Run",
  hookCardTitle: "Antigravity Hook",
  hookInstalled: "Installed",
  hookPointingElsewhere: "Pointing Elsewhere",
  hookNotInstalled: "Not Installed",
  autoManageOn: "Auto-manage: on",
  autoManageOff: "Auto-manage: off",
  installHook: "Install Hook",
  uninstallHook: "Uninstall Hook",
  hookReasonInstalled:
    "PreInvocation and Stop hooks point to this plugin's hook script and socket.",
  hookReasonNotInstalled: (hooksPath) => `No "auto-compact" entry in ${hooksPath}`,
  hookReasonFileNotFound: (hooksPath) => `Hooks file not found at ${hooksPath}`,
  hookReasonPointingDifferent: (hooksPath) =>
    `"auto-compact" exists in ${hooksPath} but points to a different command or socket.`,
  hookReasonIncomplete: (hooksPath) =>
    `"auto-compact" exists in ${hooksPath} with incomplete PreInvocation/Stop entries.`,
  statisticsTitle: "Statistics",
  statisticsLabel: "Session and lifetime compaction counters",
  stopsReceived: "Stops Received",
  turnStarts: "Turn Starts",
  compacted: "Compacted",
  dryRunMatches: "Dry-Run Matches",
  skipped: "Skipped",
  canceled: "Canceled",
  errors: "Errors",
  counterWithLifetime: (current, lifetime) => `${current} (lifetime: ${lifetime})`,
  pendingTimersTitle: (count) => `Pending Timers (${count})`,
  noPendingTimers: "No pending timers",
  noPendingTimersDesc: "Idle Antigravity sessions matching your rules will appear here.",
  pendingTimersTableLabel: "Pending compaction timers",
  colModel: "Model",
  colTokens: "Tokens",
  colTurns: "Turns",
  colFiresIn: "Fires In",
  durationDue: "due",
  durationSeconds: (secs) => `${secs}s`,
  durationMinutes: (mins) => `${mins}m`,
  durationMinutesSeconds: (mins, secs) => `${mins}m ${secs}s`,
  recentEventsTitle: (count) => `Recent Events (${count})`,
  noRecentEvents: "No events recorded yet",
  noRecentEventsDesc:
    "Events from PreInvocation, Stop, and timer evaluation will appear here.",
  recentEventsListLabel: "Recent auto-compact events",
  convPrefix: (shortId) => `conv=${shortId}`,
  pathsAndRulesTitle: "Paths & Active Rules",
  resolvedPathsLabel: "Resolved runtime paths",
  pathStateDir: "State Dir",
  pathSocket: "Socket",
  pathHooksFile: "Hooks File",
  pathOrcaCli: "Orca CLI",
  activeRulesLabel: "Active model rules",
  colRule: "Rule",
  colPattern: "Pattern",
  colMinTokens: "Min Tokens",
  colIdleTtl: "Idle / TTL",
  ruleWindow: (idleMinutes, maxIdleMinutes) => `${idleMinutes}m / ${maxIdleMinutes}m`,
  decisions: {
    compacted: "compacted",
    dry_run_would_compact: "dry_run_would_compact",
    scheduled: "scheduled",
    skipped: "skipped",
    canceled_by_new_turn: "canceled_by_new_turn",
    error: "error"
  },
  reasons: {
    transcript_missing: "transcript_missing",
    transcript_missing_or_empty: "transcript_missing_or_empty",
    not_fully_idle: "not_fully_idle",
    no_planner_response: "no_planner_response",
    model_not_matched: "model_not_matched",
    below_min_turns: "below_min_turns",
    below_token_threshold: "below_token_threshold",
    already_compacted: "already_compacted",
    already_compacted_in_state: "already_compacted_in_state",
    already_dry_run_handled: "already_dry_run_handled",
    session_not_included: "session_not_included",
    workspace_excluded: "workspace_excluded",
    workspace_not_included: "workspace_not_included",
    stale_past_ttl: "stale_past_ttl",
    superseded_by_new_turn: "superseded_by_new_turn",
    session_not_found: "session_not_found",
    session_not_done: "session_not_done",
    missing_orca_session_id: "missing_orca_session_id",
    transcript_advanced: "transcript_advanced",
    send_compact_failed: "send_compact_failed"
  },
  statusBarError: "Compact: ERR",
  statusBarText: (mode, pendingCount, hookReady) => {
    const pendingLabel = pendingCount > 0 ? ` (${pendingCount})` : "";
    return hookReady
      ? `Compact: ${mode}${pendingLabel}`
      : `Compact: ${mode}${pendingLabel} (No Hook)`;
  },
  statusBarTooltip: ({ mode, running, pendingCount, hookLabel, error }) =>
    [
      `Auto Compact: ${mode}`,
      `Running: ${running ? "yes" : "no"}`,
      `Pending: ${pendingCount}`,
      `Hook: ${hookLabel}`,
      error ? `Error: ${error}` : null
    ]
      .filter(Boolean)
      .join(" | "),
  notificationCompactedBody: (model, tokensLabel) =>
    `Compacted ${model} (${tokensLabel} tokens)`,
  commandOpenPanel: (mode, pendingCount, hookLabel) =>
    `Auto Compact (${mode}) • pending=${pendingCount} • hook=${hookLabel}. Open the Auto Compact panel in the right sidebar for full controls.`,
  commandToggleDryRun: (mode) => `Auto Compact mode switched to ${mode}`,
  hookActionAutoInstalled: (hooksPath) => `Auto-installed hook at ${hooksPath}`,
  hookActionAutoInstallFailed: (error) => `Auto-install hook failed: ${error}`,
  hookActionInstalled: (hooksPath, backupPath) =>
    backupPath
      ? `Installed hook into ${hooksPath} (backup: ${backupPath})`
      : `Installed hook into ${hooksPath}`,
  hookActionInstallFailed: (error) => `Failed to install hook: ${error}`,
  hookActionUninstalled: (hooksPath, backupPath) =>
    `Removed auto-compact from ${hooksPath}${backupPath ? ` (backup: ${backupPath})` : ""}`,
  hookActionUninstallNotFound: (hooksPath) => `No auto-compact entry found in ${hooksPath}`,
  hookActionUninstallFailed: (error) => `Failed to uninstall hook: ${error}`
};

const jaMessages: Messages = {
  pluginName: "Auto Compact",
  loadingStatusLabel: "Auto Compact の状態を読み込み中",
  connectingWorker: "Auto Compact ワーカーに接続中...",
  modeDryRun: "ドライラン",
  modeLive: "ライブ",
  refreshLabel: "更新",
  refreshTooltip: "設定を再読み込みして状態を更新",
  workerRequestFailed: "ワーカー要求エラー",
  configurationWarning: "設定の警告",
  daemonError: "デーモンエラー",
  engineModeTitle: "エンジンモード",
  engineModeDryRunDesc:
    "ドライランはアイドル状態のセッションを判定し、/compact を送信せずに一致をログへ記録します。",
  engineModeLiveDesc:
    "ライブモードはトークン数・ターン数・TTL の条件を満たすアイドルセッションへ /compact を送信します。",
  socketActive: "ソケット稼働中",
  socketStopped: "ソケット停止",
  minTurns: (count) => `最小ターン数: ${count}`,
  switchToLive: "ライブに切り替え",
  switchToDryRun: "ドライランに切り替え",
  hookCardTitle: "Antigravity フック",
  hookInstalled: "インストール済み",
  hookPointingElsewhere: "別パスを参照中",
  hookNotInstalled: "未インストール",
  autoManageOn: "自動管理: オン",
  autoManageOff: "自動管理: オフ",
  installHook: "フックをインストール",
  uninstallHook: "フックをアンインストール",
  hookReasonInstalled:
    "PreInvocation と Stop フックはこのプラグインのフックとソケットを参照しています。",
  hookReasonNotInstalled: (hooksPath) => `${hooksPath} に "auto-compact" エントリがありません`,
  hookReasonFileNotFound: (hooksPath) => `フックファイルが見つかりません: ${hooksPath}`,
  hookReasonPointingDifferent: (hooksPath) =>
    `${hooksPath} に "auto-compact" がありますが、別のコマンドまたはソケットを参照しています。`,
  hookReasonIncomplete: (hooksPath) =>
    `${hooksPath} の "auto-compact" エントリで PreInvocation/Stop の設定が不完全です。`,
  statisticsTitle: "統計",
  statisticsLabel: "セッションおよび累計のコンパクション回数",
  stopsReceived: "Stop 受信数",
  turnStarts: "ターン開始数",
  compacted: "圧縮実行",
  dryRunMatches: "ドライラン一致",
  skipped: "スキップ",
  canceled: "キャンセル",
  errors: "エラー",
  counterWithLifetime: (current, lifetime) => `${current} (累計: ${lifetime})`,
  pendingTimersTitle: (count) => `待機中のタイマー (${count})`,
  noPendingTimers: "待機中のタイマーはありません",
  noPendingTimersDesc: "ルールに一致するアイドル状態の Antigravity セッションがここに表示されます。",
  pendingTimersTableLabel: "待機中のコンパクションタイマー",
  colModel: "モデル",
  colTokens: "トークン",
  colTurns: "ターン",
  colFiresIn: "実行まで",
  durationDue: "まもなく",
  durationSeconds: (secs) => `${secs}秒`,
  durationMinutes: (mins) => `${mins}分`,
  durationMinutesSeconds: (mins, secs) => `${mins}分${secs}秒`,
  recentEventsTitle: (count) => `最近のイベント (${count})`,
  noRecentEvents: "イベントはまだ記録されていません",
  noRecentEventsDesc: "PreInvocation・Stop・タイマー評価のイベントがここに表示されます。",
  recentEventsListLabel: "最近の自動コンパクションイベント",
  convPrefix: (shortId) => `会話=${shortId}`,
  pathsAndRulesTitle: "パスと有効ルール",
  resolvedPathsLabel: "解決済みの実行パス",
  pathStateDir: "状態ディレクトリ",
  pathSocket: "ソケット",
  pathHooksFile: "フックファイル",
  pathOrcaCli: "Orca CLI",
  activeRulesLabel: "有効なモデルルール",
  colRule: "ルール",
  colPattern: "パターン",
  colMinTokens: "最小トークン",
  colIdleTtl: "待機 / TTL",
  ruleWindow: (idleMinutes, maxIdleMinutes) => `${idleMinutes}分 / ${maxIdleMinutes}分`,
  decisions: {
    compacted: "圧縮完了",
    dry_run_would_compact: "ドライラン一致",
    scheduled: "予約済み",
    skipped: "スキップ",
    canceled_by_new_turn: "キャンセル (新ターン)",
    error: "エラー"
  },
  reasons: {
    transcript_missing: "トランスクリプト未検出",
    transcript_missing_or_empty: "トランスクリプト未検出または空",
    not_fully_idle: "完全アイドル前",
    no_planner_response: "プランナー応答なし",
    model_not_matched: "モデル対象外",
    below_min_turns: "最小ターン数未満",
    below_token_threshold: "トークンしきい値未満",
    already_compacted: "圧縮済み",
    already_compacted_in_state: "状態記録上で圧縮済み",
    already_dry_run_handled: "ドライラン記録済み",
    session_not_included: "許可セッション外",
    workspace_excluded: "除外ワークスペース",
    workspace_not_included: "許可ワークスペース外",
    stale_past_ttl: "TTL 期限切れ",
    superseded_by_new_turn: "新ターンにより置換",
    session_not_found: "セッション未検出",
    session_not_done: "セッション稼働中",
    missing_orca_session_id: "Orca セッション ID 不明",
    transcript_advanced: "トランスクリプト更新済み",
    send_compact_failed: "/compact 送信失敗"
  },
  statusBarError: "自動圧縮: エラー",
  statusBarText: (mode, pendingCount, hookReady) => {
    const pendingLabel = pendingCount > 0 ? ` (${pendingCount})` : "";
    return hookReady
      ? `自動圧縮: ${mode}${pendingLabel}`
      : `自動圧縮: ${mode}${pendingLabel} (フック未設定)`;
  },
  statusBarTooltip: ({ mode, running, pendingCount, hookLabel, error }) =>
    [
      `Auto Compact: ${mode}`,
      `稼働中: ${running ? "はい" : "いいえ"}`,
      `待機中: ${pendingCount}`,
      `フック: ${hookLabel}`,
      error ? `エラー: ${error}` : null
    ]
      .filter(Boolean)
      .join(" | "),
  notificationCompactedBody: (model, tokensLabel) =>
    `${model} を圧縮しました (${tokensLabel} トークン)`,
  commandOpenPanel: (mode, pendingCount, hookLabel) =>
    `Auto Compact (${mode}) • 待機中=${pendingCount} • フック=${hookLabel}。詳細な操作は右サイドバーの Auto Compact パネルを開いてください。`,
  commandToggleDryRun: (mode) => `Auto Compact モードを「${mode}」に切り替えました`,
  hookActionAutoInstalled: (hooksPath) => `フックを自動インストールしました: ${hooksPath}`,
  hookActionAutoInstallFailed: (error) => `フックの自動インストールに失敗しました: ${error}`,
  hookActionInstalled: (hooksPath, backupPath) =>
    backupPath
      ? `${hooksPath} にフックをインストールしました (バックアップ: ${backupPath})`
      : `${hooksPath} にフックをインストールしました`,
  hookActionInstallFailed: (error) => `フックのインストールに失敗しました: ${error}`,
  hookActionUninstalled: (hooksPath, backupPath) =>
    `${hooksPath} から auto-compact を削除しました${backupPath ? ` (バックアップ: ${backupPath})` : ""}`,
  hookActionUninstallNotFound: (hooksPath) =>
    `${hooksPath} に auto-compact エントリが見つかりませんでした`,
  hookActionUninstallFailed: (error) => `フックのアンインストールに失敗しました: ${error}`
};

const DICTIONARIES: Record<SupportedLocale, Messages> = {
  en: enMessages,
  ja: jaMessages
};

export function getMessages(locale: SupportedLocale): Messages {
  return DICTIONARIES[locale] ?? enMessages;
}

export function formatHookBadgeLabel(
  locale: SupportedLocale,
  status: HookStatusInfo["status"]
): string {
  const m = getMessages(locale);
  switch (status) {
    case "installed":
      return m.hookInstalled;
    case "pointing_elsewhere":
      return m.hookPointingElsewhere;
    case "not_installed":
      return m.hookNotInstalled;
  }
}

export function localizeHookReason(locale: SupportedLocale, hookStatus: HookStatusInfo): string {
  const m = getMessages(locale);
  if (hookStatus.status === "installed") {
    return m.hookReasonInstalled;
  }
  if (hookStatus.status === "pointing_elsewhere") {
    return hookStatus.currentCommand
      ? m.hookReasonPointingDifferent(hookStatus.hooksPath)
      : m.hookReasonIncomplete(hookStatus.hooksPath);
  }
  if (hookStatus.reason.startsWith("Hooks file not found at ")) {
    return m.hookReasonFileNotFound(hookStatus.hooksPath);
  }
  if (hookStatus.reason.startsWith('No "auto-compact" entry in ')) {
    return m.hookReasonNotInstalled(hookStatus.hooksPath);
  }
  return hookStatus.reason;
}

export function formatDecisionLabel(locale: SupportedLocale, decision: string): string {
  const m = getMessages(locale);
  return m.decisions[decision] ?? decision;
}

export function formatReasonLabel(locale: SupportedLocale, reason: string): string {
  const m = getMessages(locale);
  return m.reasons[reason] ?? reason;
}

export function formatDurationSeconds(locale: SupportedLocale, totalSeconds: number): string {
  const m = getMessages(locale);
  if (totalSeconds <= 0) {
    return m.durationDue;
  }
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (mins === 0) {
    return m.durationSeconds(secs);
  }
  return secs === 0 ? m.durationMinutes(mins) : m.durationMinutesSeconds(mins, secs);
}
