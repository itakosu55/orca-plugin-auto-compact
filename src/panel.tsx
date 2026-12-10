import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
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
  Spinner,
  Stack,
  Table,
  Text,
  type PanelContext
} from "orca";
import type { EventLogRecord, HookInstallState, PluginStatusSnapshot } from "./protocol.ts";

const statusAtom = atom<PluginStatusSnapshot | null>(null);
const busyAtom = atom<boolean>(false);
const errorAtom = atom<string | null>(null);

function formatDurationSeconds(totalSeconds: number): string {
  if (totalSeconds <= 0) {
    return "due";
  }
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (mins === 0) {
    return `${secs}s`;
  }
  return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`;
}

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

function hookBadgeLabel(state: HookInstallState): string {
  switch (state) {
    case "installed":
      return "Installed";
    case "pointing_elsewhere":
      return "Pointing Elsewhere";
    case "not_installed":
      return "Not Installed";
  }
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

function formatEventTitle(ev: EventLogRecord): string {
  const model = ev.model ? ` · ${ev.model}` : "";
  const tokens = ev.contextTokens !== undefined ? ` (${formatTokens(ev.contextTokens)})` : "";
  return `${ev.decision}${model}${tokens}`;
}

function formatEventDescription(ev: EventLogRecord): string {
  const parts: string[] = [];
  if (ev.reason) {
    parts.push(ev.reason);
  }
  if (ev.detail) {
    parts.push(ev.detail);
  }
  if (ev.conversationId) {
    parts.push(`conv=${ev.conversationId.slice(0, 12)}`);
  }
  return parts.join(" · ") || ev.ts;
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
    const next = await plugin.request(name);
    set(statusAtom, next);
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err));
  } finally {
    set(busyAtom, false);
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on("status.changed", (next) => {
      set(statusAtom, next);
    })
  );
  void plugin
    .request("status")
    .then((initial) => {
      if (!ctx.signal.aborted) {
        set(statusAtom, initial);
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
  const busy = read(busyAtom);
  const rpcError = read(errorAtom);

  if (!status && !rpcError) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>Auto Compact</Heading>
          <Spinner label="Loading Auto Compact status" />
        </Row>
        <Text muted size="sm">
          Connecting to Auto Compact worker...
        </Text>
      </Stack>
    );
  }

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>Auto Compact</Heading>
          {status ? (
            <Badge tone={status.dryRun ? "neutral" : "success"}>
              {status.dryRun ? "DRY-RUN" : "LIVE"}
            </Badge>
          ) : null}
        </Row>
        <IconButton
          icon="refresh"
          label="Refresh"
          tooltip="Reload settings and refresh status"
          variant="ghost"
          size="sm"
          disabled={busy}
          onPress={() => void runAction("refresh")}
        />
      </Row>

      {rpcError ? (
        <Callout tone="danger" title="Worker Request Failed" icon="error">
          <Text size="sm">{rpcError}</Text>
        </Callout>
      ) : null}

      {status?.configError ? (
        <Callout tone="warning" title="Configuration Warning" icon="warning">
          <Text size="sm">{status.configError}</Text>
        </Callout>
      ) : null}

      {status?.daemonError ? (
        <Callout tone="danger" title="Daemon Error" icon="error">
          <Text size="sm">{status.daemonError}</Text>
        </Callout>
      ) : null}

      {status ? (
        <>
          <Card
            title="Engine Mode"
            description={
              status.dryRun
                ? "Dry-run evaluates idle sessions and logs matches without sending /compact."
                : "Live mode sends /compact to idle sessions that meet token, turn, and TTL rules."
            }
          >
            <Stack gap="sm">
              <Row justify="between" align="center" wrap>
                <Row gap="xs" align="center">
                  <Badge tone={status.running ? "success" : "danger"}>
                    {status.running ? "Socket Active" : "Socket Stopped"}
                  </Badge>
                  <Text size="xs" muted>
                    Min turns: {status.minUserTurns}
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
                  {status.dryRun ? "Switch to Live" : "Switch to Dry-Run"}
                </Button>
              </Row>
            </Stack>
          </Card>

          <Card title="Antigravity Hook" description={status.hookStatus.reason}>
            <Stack gap="sm">
              <Row justify="between" align="center" wrap>
                <Badge tone={hookBadgeTone(status.hookStatus.status)}>
                  {hookBadgeLabel(status.hookStatus.status)}
                </Badge>
                <Text size="xs" muted>
                  Auto-manage: {status.autoManageHook ? "on" : "off"}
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
                  Install Hook
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  tone="danger"
                  icon="delete"
                  disabled={busy || status.hookStatus.status === "not_installed"}
                  onPress={() => void runAction("uninstallHook")}
                >
                  Uninstall Hook
                </Button>
              </Row>
            </Stack>
          </Card>

          <Card title="Statistics">
            <KeyValue
              label="Session and lifetime compaction counters"
              items={[
                { label: "Stops Received", value: status.stats.stopsReceived },
                { label: "Turn Starts", value: status.stats.turnStartsReceived },
                {
                  label: "Compacted",
                  value: `${status.stats.compactedCount} (lifetime: ${status.lifetimeStats.compactedCount})`,
                  tone: status.stats.compactedCount > 0 ? "success" : "neutral"
                },
                {
                  label: "Dry-Run Matches",
                  value: `${status.stats.dryRunCount} (lifetime: ${status.lifetimeStats.dryRunCount})`
                },
                { label: "Skipped", value: status.stats.skippedCount },
                { label: "Canceled", value: status.stats.canceledCount },
                {
                  label: "Errors",
                  value: status.stats.errorCount,
                  tone: status.stats.errorCount > 0 ? "danger" : "neutral"
                }
              ]}
            />
          </Card>

          <Card title={`Pending Timers (${status.pending.length})`}>
            {status.pending.length === 0 ? (
              <EmptyState
                title="No pending timers"
                description="Idle Antigravity sessions matching your rules will appear here."
                icon="gauge"
              />
            ) : (
              <Table
                label="Pending compaction timers"
                maxHeight="sm"
                columns={[
                  { key: "model", label: "Model", width: "md" },
                  { key: "tokens", label: "Tokens", align: "end", width: "xs" },
                  { key: "turns", label: "Turns", align: "end", width: "xs" },
                  { key: "firesIn", label: "Fires In", align: "end", width: "xs" }
                ]}
                rows={status.pending.map((item) => ({
                  key: item.conversationId,
                  cells: {
                    model: item.model,
                    tokens: formatTokens(item.contextTokens),
                    turns: item.userTurns,
                    firesIn: formatDurationSeconds(item.remainingSeconds)
                  }
                }))}
              />
            )}
          </Card>

          <Card title={`Recent Events (${status.recentEvents.length})`}>
            {status.recentEvents.length === 0 ? (
              <EmptyState
                title="No events recorded yet"
                description="Events from PreInvocation, Stop, and timer evaluation will appear here."
                icon="activity"
              />
            ) : (
              <List label="Recent auto-compact events">
                {status.recentEvents.slice(0, 15).map((ev, idx) => (
                  <ListItem
                    key={`${ev.tsMs}-${ev.decision}-${ev.conversationId ?? idx}-${idx}`}
                    title={formatEventTitle(ev)}
                    description={formatEventDescription(ev)}
                    icon={eventIcon(ev)}
                  >
                    <RelativeTime at={ev.tsMs} format="short" muted />
                  </ListItem>
                ))}
              </List>
            )}
          </Card>

          <Collapsible title="Paths & Active Rules" defaultOpen={false}>
            <Stack gap="sm">
              <KeyValue
                label="Resolved runtime paths"
                items={[
                  { label: "State Dir", value: status.paths.stateDir, code: true },
                  { label: "Socket", value: status.paths.socketPath, code: true },
                  { label: "Hooks File", value: status.hookStatus.hooksPath, code: true },
                  { label: "Orca CLI", value: status.paths.orcaCliCommand, code: true }
                ]}
              />
              <Table
                label="Active model rules"
                maxHeight="sm"
                columns={[
                  { key: "name", label: "Rule", width: "sm" },
                  { key: "pattern", label: "Pattern", width: "md" },
                  { key: "minTokens", label: "Min Tokens", align: "end", width: "xs" },
                  { key: "window", label: "Idle / TTL", align: "end", width: "xs" }
                ]}
                rows={status.rules.map((r) => ({
                  key: r.name,
                  cells: {
                    name: r.name,
                    pattern: r.modelPattern,
                    minTokens: formatTokens(r.minContextTokens),
                    window: `${r.idleMinutes}m / ${r.maxIdleMinutes}m`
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
