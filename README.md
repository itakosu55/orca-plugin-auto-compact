<p align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="Auto Compact" />
</p>

<h1 align="center">Auto Compact (<code>auto-compact</code>)</h1>

<p align="center">
  An Orca <code>trusted-worker</code> plugin (no build step, zero runtime dependencies) that automatically compacts idle Antigravity sessions via <code>/compact</code> once context usage, user turn count, and idle duration thresholds are met.
</p>

## Overview

Long Antigravity conversations accumulate large prompt caches. `auto-compact` runs an idle timer engine inside an Orca plugin worker, listens to Antigravity `PreInvocation` and `Stop` lifecycle hooks over a Unix domain socket, and sends `/compact` only when it is safe to do so.

Key features:
- **Dry-run by default (`dryRun: true`)**: Evaluates sessions, tracks pending timers, and logs `dry_run_would_compact` without modifying any running session until you switch to Live mode.
- **Opt-in hook management (`autoManageHook: false`)**: Loading or enabling the plugin never silently modifies `~/.gemini/config/hooks.json`. Install or uninstall the hook from the Auto Compact panel, command palette, or opt in via Settings.
- **Collision-safe defaults**: Stores its Unix socket, state, and event log under `~/.local/state/orca-plugin-auto-compact/`, separate from any standalone daemon installation.
- **Declarative Orca dashboard & status bar**: Live view of mode (`DRY-RUN` / `LIVE`), hook status (`Installed` / `Pointing Elsewhere` / `Not Installed`), pending timers, recent events, lifetime stats, and resolved paths.
- **Bilingual UI & notifications (`en` / `ja`)**: Defaults to `"auto"` (following Orca's UI locale with system `LC_ALL` / `LC_MESSAGES` / `LANG` fallback), or can be pinned to English or Japanese via the `language` setting.

## Architecture

- [`orca-plugin.json`](orca-plugin.json): Manifest v2 (`execution: "trusted-worker"`, `pluginApi: 1`, `engines.orca: ">=1.4.274"`) declaring settings, commands, status bar item, declarative panel with an inline SVG icon (`minimize-2`), plugin listing icon ([`assets/icon.png`](assets/icon.png)), and minimal capabilities (`settings:own`, `storage:own`, `notifications:show`).
- [`src/i18n.ts`](src/i18n.ts): English and Japanese message dictionaries and locale resolution helpers (`"auto"` / `"en"` / `"ja"`).
- [`src/main.ts`](src/main.ts): Orca trusted-worker entrypoint (`activate` / `deactivate`) managing the `AutoCompactDaemon`, reading settings via `settings.get` + `settings.onDidChange`, persisting lifetime stats in `orca.storage`, updating the status bar, showing optional desktop notifications, and exposing panel RPC handlers.
- [`src/panel.tsx`](src/panel.tsx): Declarative Orca components UI panel communicating with the worker via `plugin.request` and `plugin.on("status.changed")`.
- [`scripts/hook.mjs`](scripts/hook.mjs): Pure Node ESM hook script (zero dependencies) executed by Antigravity `PreInvocation` and `Stop` hooks with `--socket <socketPath>`. Reads stdin with a 250ms bound, writes to the daemon Unix socket with a 300ms timeout, and always exits `0` with strict protojson (`{}` for `PreInvocation`, `{"decision":""}` for `Stop`).
- [`src/transcript.ts`](src/transcript.ts): Streaming JSONL parser for Antigravity `transcript.jsonl`, counting real `USER_INPUT` turns (excluding `/compact`), detecting `CHECKPOINT` after the last user turn, and computing `contextTokens = input_tokens + cache_read_tokens`.
- [`src/evaluator.ts`](src/evaluator.ts): Pure rule evaluator checking `fullyIdle`, model regex rules, `minUserTurns`, `minContextTokens`, checkpoint/state deduplication, workspace include/exclude filters, and `maxIdleMinutes` TTL expiration.
- [`src/daemon.ts`](src/daemon.ts): Unix domain socket server with startup lock, stale socket detection, turn-generation race guards, atomic state persistence, wakeup timer + periodic fallback, and pre-fire re-verification.
- [`src/hooks-installer.ts`](src/hooks-installer.ts): Safely installs/uninstalls/inspects the `"auto-compact"` section in `~/.gemini/config/hooks.json` while preserving existing entries (such as `orca-status`) verbatim and writing timestamped backups.

## Installation & Development Load

### Install from local folder or Git

```sh
# Inspect plugin manifest and permissions
orca plugin validate .

# Load as a development plugin in Orca (prints the approval fingerprint)
orca plugin dev load .
orca plugin dev load . --approve <fingerprint>
```

Once enabled, open the **Auto Compact** panel in Orca's right sidebar (or run **Auto Compact: Show Status** from the command palette).

## Antigravity Hook Setup

Because `autoManageHook` defaults to `false`, the plugin does not touch `~/.gemini/config/hooks.json` automatically on first load.

1. Open the **Auto Compact** panel in Orca's right sidebar.
2. Check the **Antigravity Hook** card:
   - **Not Installed**: Click **Install Hook** (or run `Auto Compact: Install Antigravity Hook`).
   - **Pointing Elsewhere**: Another `"auto-compact"` command or socket path is configured; click **Install Hook** to point it to this plugin's `scripts/hook.mjs` and `--socket` path.
3. Existing entries in `~/.gemini/config/hooks.json` are preserved verbatim, and a timestamped backup (`hooks.json.bak.<timestamp>`) is saved in the plugin state directory before any write.
4. Click **Uninstall Hook** (or run `Auto Compact: Uninstall Antigravity Hook`) to remove only the `"auto-compact"` entry.

## Settings Reference

All settings are configurable in **Orca Settings → Plugins → Auto Compact**:

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `dryRun` | boolean | `true` | Evaluates and logs candidates without sending `/compact`. |
| `language` | string | `"auto"` | Display language (`"auto"`, `"en"`, `"ja"`). `"auto"` follows Orca UI locale (falling back to `LC_ALL` / `LC_MESSAGES` / `LANG`). |
| `autoManageHook` | boolean | `false` | Opt-in: install hook on `activate` and remove on `deactivate`. |
| `minUserTurns` | integer | `2` | Minimum real user turns (excluding `/compact`) required. |
| `neonMinTokens` | integer | `150000` | Minimum context tokens for `^gemini-4-neon`. |
| `neonIdleMinutes` | integer | `20` | Idle delay in minutes for `^gemini-4-neon`. |
| `neonMaxIdleMinutes` | integer | `28` | TTL expiration in minutes for `^gemini-4-neon`. |
| `carbonMinTokens` | integer | `150000` | Minimum context tokens for `^gemini-4-carbon`. |
| `carbonIdleMinutes` | integer | `30` | Idle delay in minutes for `^gemini-4-carbon`. |
| `carbonMaxIdleMinutes` | integer | `50` | TTL expiration in minutes for `^gemini-4-carbon`. |
| `customRulesJson` | string | `""` | Optional JSON array of custom rule objects evaluated before built-in rules. |
| `includeWorkspaces` | string | `""` | Comma/newline-separated workspace names, repos, or path prefixes to allow. |
| `excludeWorkspaces` | string | `""` | Comma/newline-separated workspace names, repos, or path prefixes to skip. |
| `notifyOnCompact` | boolean | `true` | Show an Orca desktop notification after a live compaction. |
| `orcaCliCommand` | string | `""` | Optional override for the `orca` CLI executable path. |
| `stateDir` | string | `""` | Optional override for state directory (defaults to `~/.local/state/orca-plugin-auto-compact`). |

## Safety Guards

- **Turn-generation race guard**: A `PreInvocation` (`invocationNum === 0`) hook bumps turn generations and cancels any pending timer immediately, preventing stale `Stop` events that finish parsing after a new turn starts from scheduling a timer.
- **Pre-fire re-verification**: Before firing, the daemon re-reads `transcript.jsonl` (verifying `lastPlanner.stepIndex` has not advanced and no `CHECKPOINT` appeared), checks `orca agent show --id <sessionId> --json` (`state === "done"`), re-evaluates workspace filters and TTL, and skips if anything changed.
- **Fail-open hook script**: `scripts/hook.mjs` bounds stdin reads (250ms) and socket IPC (300ms) and always exits `0` with valid protojson so Antigravity turns are never blocked.
- **Atomic writes & lockfiles**: State files (`state.json`) and `hooks.json` are written atomically via temp-file + `rename`, and socket startup uses an exclusive PID lockfile without unlinking non-socket files.

## Extending Rules

To target additional models or override built-in thresholds, set `customRulesJson` to a JSON array of rule objects. Custom rules are evaluated before the built-in `gemini-4-neon` and `gemini-4-carbon` rules:

```json
[
  {
    "name": "gemini-4-hydrogen",
    "modelPattern": "^gemini-4-hydrogen",
    "minContextTokens": 180000,
    "idleMinutes": 25,
    "maxIdleMinutes": 40
  }
]
```

## Development & Testing

```sh
# Refresh Orca TypeScript definitions into .orca/types/
orca plugin types .

# Typecheck (uses .orca/types/ and types/node-builtins.d.ts; no npm install required)
tsc -p .

# Validate manifest & capabilities
orca plugin validate .

# Inspect permissions and content hash
orca plugin inspect .

# Render declarative panel scenarios
orca plugin check .

# Run unit and integration tests (node:test + orca/testing)
orca plugin test .
```

## License

[MIT](LICENSE)
