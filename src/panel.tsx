import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  env,
  Heading,
  IconButton,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  set,
  settings,
  Spinner,
  Stack,
  storage,
  Table,
  Text,
  type PanelContext
} from "orca";
import {
  formatDecisionLabel,
  formatDurationSeconds,
  formatHookBadgeLabel,
  formatReasonLabel,
  getMessages,
  localizeHookReason,
  normalizeLanguageSetting,
  resolveLocale,
  UI_LOCALE_STORAGE_KEY,
  type LanguageSetting,
  type SupportedLocale
} from "./i18n.ts";
import type { EventLogRecord, HookInstallState, PluginStatusSnapshot } from "./protocol.ts";

const statusAtom = atom<PluginStatusSnapshot | null>(null);
const languageAtom = atom<LanguageSetting | null>(null);
const busyAtom = atom<boolean>(false);
const errorAtom = atom<string | null>(null);

let lastSyncedUiLocale: string | null = null;
let panelActive = false;

function formatTokens(tokens: number | undefined): string {
  if (typeof tokens !== "number" || !Number.isFinite(tokens)) {
    return "-";
  }
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(tokens);
}

function hookBadgeTone(state: HookInstallState): "success" | "warning" {
  return state === "installed" ? "success" : "warning";
}

function eventIcon(ev: EventLogRecord): "check" | "warning" | "error" | "info" | "zap" {
  switch (ev.decision) {
    case "compacted":
      return "check";
    case "dry_run_would_compact":
      return "zap";
    case "error":
      return "error";
    case "canceled_by_new_turn":
      return "warning";
    default:
      return "info";
  }
}

function formatEventTitle(locale: SupportedLocale, ev: EventLogRecord): string {
  const decision = formatDecisionLabel(locale, ev.decision);
  const model = ev.model ? ` · ${ev.model}` : "";
  const tokens = ev.contextTokens !== undefined ? ` (${formatTokens(ev.contextTokens)})` : "";
  return `${decision}${model}${tokens}`;
}

function formatEventDescription(locale: SupportedLocale, ev: EventLogRecord): string {
  const m = getMessages(locale);
  const parts: string[] = [];
  if (ev.reason) {
    parts.push(formatReasonLabel(locale, ev.reason));
  }
  if (ev.detail) {
    parts.push(ev.detail);
  }
  if (ev.conversationId) {
    parts.push(m.convPrefix(ev.conversationId.slice(0, 12)));
  }
  return parts.join(" · ") || ev.ts;
}

function getCurrentEnvLocale(): string | undefined {
  return typeof env?.locale === "string" && env.locale.trim().length > 0
    ? env.locale.trim()
    : undefined;
}

function syncUiLocaleIfNeeded(rawLocale: string | undefined): void {
  const trimmed = typeof rawLocale === "string" ? rawLocale.trim() : "";
  if (!trimmed || trimmed === lastSyncedUiLocale) {
    return;
  }
  lastSyncedUiLocale = trimmed;
  if (typeof storage?.set === "function") {
    void storage.set(UI_LOCALE_STORAGE_KEY, trimmed).catch(() => {
      // Ignore unavailable storage errors during teardown.
    });
  }
}

async function runAction(
  name: "status" | "toggleDryRun" | "installHook" | "uninstallHook" | "refresh"
): Promise<void> {
  if (read(busyAtom)) {
    return;
  }
  set(busyAtom, true);
  set(errorAtom, null);
  try {
    const uiLocale = getCurrentEnvLocale();
    const next =
      name === "status" || name === "refresh"
        ? await plugin.request(name, uiLocale ? { uiLocale } : undefined)
        : await plugin.request(name);
    set(statusAtom, next);
    set(languageAtom, next.language ?? null);
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err));
  } finally {
    set(busyAtom, false);
  }
}

export function setup(ctx: PanelContext): void {
  lastSyncedUiLocale = null;
  panelActive = true;

  ctx.subscriptions.push({
    dispose: () => {
      panelActive = false;
      lastSyncedUiLocale = null;
    }
  });

  const initialEnvLocale = getCurrentEnvLocale();
  syncUiLocaleIfNeeded(initialEnvLocale);

  if (typeof settings?.get === "function") {
    void settings
      .get("language")
      .then((value) => {
        if (!ctx.signal.aborted && value !== undefined && value !== null) {
          set(languageAtom, normalizeLanguageSetting(value));
        }
      })
      .catch(() => {
        // Ignore unavailable settings errors in standalone mocks.
      });
  }

  if (typeof settings?.onDidChange === "function") {
    ctx.subscriptions.push(
      settings.onDidChange((change) => {
        if (change.key === "language" && typeof settings.get === "function") {
          void settings
            .get("language")
            .then((value) => {
              if (!ctx.signal.aborted) {
                set(languageAtom, normalizeLanguageSetting(value));
              }
            })
            .catch(() => {});
        }
      })
    );
  }

  ctx.subscriptions.push(
    plugin.on("status.changed", (next) => {
      set(statusAtom, next);
      if (next.language) {
        set(languageAtom, next.language);
      }
    })
  );

  void plugin
    .request("status", initialEnvLocale ? { uiLocale: initialEnvLocale } : undefined)
    .then((initial) => {
      if (!ctx.signal.aborted) {
        set(statusAtom, initial);
        if (initial.language && read(languageAtom) === null) {
          set(languageAtom, initial.language);
        }
      }
    })
    .catch((err) => {
      if (!ctx.signal.aborted) {
        set(errorAtom, err instanceof Error ? err.message : String(err));
      }
    });
}

export default function Panel() {
  const status = read(statusAtom);
  const configuredLanguage = read(languageAtom);
  const busy = read(busyAtom);
  const rpcError = read(errorAtom);

  const currentEnvLocale = getCurrentEnvLocale();
  if (panelActive && currentEnvLocale && currentEnvLocale !== lastSyncedUiLocale) {
    queueMicrotask(() => {
      if (panelActive) {
        syncUiLocaleIfNeeded(currentEnvLocale);
      }
    });
  }

  const effectiveSetting = configuredLanguage ?? status?.language ?? "auto";
  const locale = resolveLocale(effectiveSetting, {
    uiLocale: currentEnvLocale ?? status?.locale
  });
  const m = getMessages(locale);

  if (!status && !rpcError) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>{m.pluginName}</Heading>
          <Spinner label={m.loadingStatusLabel} />
        </Row>
        <Text muted size="sm">
          {m.connectingWorker}
        </Text>
      </Stack>
    );
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>{m.pluginName}</Heading>
          {status ? (
            <Badge tone={status.dryRun ? "neutral" : "success"}>
              {status.dryRun ? m.modeDryRun : m.modeLive}
            </Badge>
          ) : null}
        </Row>
        <IconButton
          icon="refresh"
          label={m.refreshLabel}
          tooltip={m.refreshTooltip}
          variant="ghost"
          size="sm"
          disabled={busy}
          onPress={() => void runAction("refresh")}
        />
      </Row>

      {rpcError ? (
        <Callout tone="danger" title={m.workerRequestFailed} icon="error">
          <Text size="sm">{rpcError}</Text>
        </Callout>
      ) : null}

      {status?.configError ? (
        <Callout tone="warning" title={m.configurationWarning} icon="warning">
          <Text size="sm">{status.configError}</Text>
        </Callout>
      ) : null}

      {status?.daemonError ? (
        <Callout tone="danger" title={m.daemonError} icon="error">
          <Text size="sm">{status.daemonError}</Text>
        </Callout>
      ) : null}

      {status ? (
        <>
          <Card
            title={m.engineModeTitle}
            description={status.dryRun ? m.engineModeDryRunDesc : m.engineModeLiveDesc}
          >
            <Stack gap="sm">
              <Row justify="between" align="center" wrap>
                <Row gap="xs" align="center">
                  <Badge tone={status.running ? "success" : "danger"}>
                    {status.running ? m.socketActive : m.socketStopped}
                  </Badge>
                  <Text size="xs" muted>
                    {m.minTurns(status.minUserTurns)}
                  </Text>
                </Row>
                <Button
                  size="sm"
                  variant={status.dryRun ? "solid" : "outline"}
                  tone={status.dryRun ? "accent" : "neutral"}
                  icon="zap"
                  disabled={busy}
                  onPress={() => void runAction("toggleDryRun")}
                >
                  {status.dryRun ? m.switchToLive : m.switchToDryRun}
                </Button>
              </Row>
            </Stack>
          </Card>

          <Card
            title={m.hookCardTitle}
            description={localizeHookReason(locale, status.hookStatus)}
          >
            <Stack gap="sm">
              <Row justify="between" align="center" wrap>
                <Badge tone={hookBadgeTone(status.hookStatus.status)}>
                  {formatHookBadgeLabel(locale, status.hookStatus.status)}
                </Badge>
                <Text size="xs" muted>
                  {status.autoManageHook ? m.autoManageOn : m.autoManageOff}
                </Text>
              </Row>

              {status.hookStatus.currentCommand ? (
                <Code block>{status.hookStatus.currentCommand}</Code>
              ) : null}

              {status.hookActionMessage ? (
                <Text size="xs" muted>
                  {status.hookActionMessage}
                </Text>
              ) : null}

              <Row gap="xs" wrap>
                <Button
                  size="sm"
                  variant={status.hookStatus.status === "installed" ? "outline" : "solid"}
                  icon="plug"
                  disabled={busy}
                  onPress={() => void runAction("installHook")}
                >
                  {m.installHook}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  tone="danger"
                  icon="delete"
                  disabled={busy || status.hookStatus.status === "not_installed"}
                  onPress={() => void runAction("uninstallHook")}
                >
                  {m.uninstallHook}
                </Button>
              </Row>
            </Stack>
          </Card>

          <Card title={m.statisticsTitle}>
            <KeyValue
              label={m.statisticsLabel}
              items={[
                { label: m.stopsReceived, value: status.stats.stopsReceived },
                { label: m.turnStarts, value: status.stats.turnStartsReceived },
                {
                  label: m.compacted,
                  value: m.counterWithLifetime(
                    status.stats.compactedCount,
                    status.lifetimeStats.compactedCount
                  ),
                  tone: status.stats.compactedCount > 0 ? "success" : "neutral"
                },
                {
                  label: m.dryRunMatches,
                  value: m.counterWithLifetime(
                    status.stats.dryRunCount,
                    status.lifetimeStats.dryRunCount
                  )
                },
                { label: m.skipped, value: status.stats.skippedCount },
                { label: m.canceled, value: status.stats.canceledCount },
                {
                  label: m.errors,
                  value: status.stats.errorCount,
                  tone: status.stats.errorCount > 0 ? "danger" : "neutral"
                }
              ]}
            />
          </Card>

          <Card title={m.pendingTimersTitle(status.pending.length)}>
            {status.pending.length === 0 ? (
              <EmptyState
                title={m.noPendingTimers}
                description={m.noPendingTimersDesc}
                icon="gauge"
              />
            ) : (
              <Table
                label={m.pendingTimersTableLabel}
                maxHeight="sm"
                columns={[
                  { key: "model", label: m.colModel, width: "md" },
                  { key: "tokens", label: m.colTokens, align: "end", width: "xs" },
                  { key: "turns", label: m.colTurns, align: "end", width: "xs" },
                  { key: "firesIn", label: m.colFiresIn, align: "end", width: "xs" }
                ]}
                rows={status.pending.map((item) => ({
                  key: item.conversationId,
                  cells: {
                    model: item.model,
                    tokens: formatTokens(item.contextTokens),
                    turns: item.userTurns,
                    firesIn: formatDurationSeconds(locale, item.remainingSeconds)
                  }
                }))}
              />
            )}
          </Card>

          <Card title={m.recentEventsTitle(status.recentEvents.length)}>
            {status.recentEvents.length === 0 ? (
              <EmptyState
                title={m.noRecentEvents}
                description={m.noRecentEventsDesc}
                icon="activity"
              />
            ) : (
              <List label={m.recentEventsListLabel}>
                {status.recentEvents.slice(0, 15).map((ev, idx) => (
                  <ListItem
                    key={`${ev.tsMs}-${ev.decision}-${ev.conversationId ?? idx}-${idx}`}
                    title={formatEventTitle(locale, ev)}
                    description={formatEventDescription(locale, ev)}
                    icon={eventIcon(ev)}
                  >
                    <RelativeTime at={ev.tsMs} format="short" muted />
                  </ListItem>
                ))}
              </List>
            )}
          </Card>

          <Collapsible title={m.pathsAndRulesTitle} defaultOpen={false}>
            <Stack gap="sm">
              <KeyValue
                label={m.resolvedPathsLabel}
                items={[
                  { label: m.pathStateDir, value: status.paths.stateDir, code: true },
                  { label: m.pathSocket, value: status.paths.socketPath, code: true },
                  { label: m.pathHooksFile, value: status.hookStatus.hooksPath, code: true },
                  { label: m.pathOrcaCli, value: status.paths.orcaCliCommand, code: true }
                ]}
              />
              <Table
                label={m.activeRulesLabel}
                maxHeight="sm"
                columns={[
                  { key: "name", label: m.colRule, width: "sm" },
                  { key: "pattern", label: m.colPattern, width: "md" },
                  { key: "minTokens", label: m.colMinTokens, align: "end", width: "xs" },
                  { key: "window", label: m.colIdleTtl, align: "end", width: "xs" }
                ]}
                rows={status.rules.map((r) => ({
                  key: r.name,
                  cells: {
                    name: r.name,
                    pattern: r.modelPattern,
                    minTokens: formatTokens(r.minContextTokens),
                    window: m.ruleWindow(r.idleMinutes, r.maxIdleMinutes)
                  }
                }))}
              />
            </Stack>
          </Collapsible>
        </>
      ) : null}
    </Stack>
  );
}
