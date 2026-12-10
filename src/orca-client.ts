import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface OrcaSessionStateResult {
  found: boolean;
  kind: "chat" | "terminal" | "unknown";
  state: string | null;
  workspace: string | null;
  repo: string | null;
  updatedAt: number | null;
  terminalHandle: string | null;
  error?: string;
}

export interface CompactTarget {
  kind: "chat" | "terminal";
  orcaSessionId: string | null;
  terminalHandle?: string | null;
}

export interface OrcaSendResult {
  ok: boolean;
  stdout?: string;
  error?: string;
}

export interface OrcaClient {
  getSessionState(orcaSessionId: string): Promise<OrcaSessionStateResult>;
  sendCompact(target: CompactTarget): Promise<OrcaSendResult>;
}

export function normalizeOrcaSessionId(id: string): string {
  const trimmed = id.trim();
  return trimmed.startsWith("orca_session_id:") ? trimmed : `orca_session_id:${trimmed}`;
}

interface OrcaPlaceRaw {
  kind?: unknown;
  state?: unknown;
  workspace?: unknown;
  repo?: unknown;
  updatedAt?: unknown;
  terminalHandle?: unknown;
  handle?: unknown;
}

interface OrcaShowResponseRaw {
  ok?: unknown;
  result?: {
    kind?: unknown;
    places?: OrcaPlaceRaw[];
  };
}

export class CliOrcaClient implements OrcaClient {
  private readonly cliCommand: string;
  private readonly timeoutMs: number;

  constructor(cliCommand: string, timeoutMs = 10_000) {
    this.cliCommand = cliCommand;
    this.timeoutMs = timeoutMs;
  }

  async getSessionState(orcaSessionId: string): Promise<OrcaSessionStateResult> {
    const normalizedId = normalizeOrcaSessionId(orcaSessionId);
    try {
      const { stdout } = await execFileAsync(
        this.cliCommand,
        ["agent", "show", "--id", normalizedId, "--json"],
        { timeout: this.timeoutMs, maxBuffer: 1024 * 1024 }
      );
      const parsed = JSON.parse(stdout) as OrcaShowResponseRaw;
      const places = Array.isArray(parsed.result?.places) ? parsed.result.places : [];
      if (!parsed.ok || places.length === 0) {
        return {
          found: false,
          kind: "unknown",
          state: null,
          workspace: null,
          repo: null,
          updatedAt: null,
          terminalHandle: null
        };
      }

      // If resumed in multiple places, any non-"done" state means the session is not idle.
      const primary = places.find((p) => p.state !== "done") ?? places[0]!;
      const rawKind =
        typeof primary.kind === "string"
          ? primary.kind
          : typeof parsed.result?.kind === "string"
            ? parsed.result.kind
            : "unknown";
      const kind: "chat" | "terminal" | "unknown" =
        rawKind === "chat" || rawKind === "terminal" ? rawKind : "unknown";

      const terminalHandle =
        typeof primary.terminalHandle === "string"
          ? primary.terminalHandle
          : typeof primary.handle === "string"
            ? primary.handle
            : null;

      return {
        found: true,
        kind,
        state: typeof primary.state === "string" ? primary.state : null,
        workspace: typeof primary.workspace === "string" ? primary.workspace : null,
        repo: typeof primary.repo === "string" ? primary.repo : null,
        updatedAt: typeof primary.updatedAt === "number" ? primary.updatedAt : null,
        terminalHandle
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        found: false,
        kind: "unknown",
        state: null,
        workspace: null,
        repo: null,
        updatedAt: null,
        terminalHandle: null,
        error: message
      };
    }
  }

  async sendCompact(target: CompactTarget): Promise<OrcaSendResult> {
    try {
      let args: string[];
      if (target.kind === "terminal" && target.terminalHandle) {
        args = [
          "terminal",
          "send",
          "--terminal",
          target.terminalHandle,
          "--text",
          "/compact",
          "--enter",
          "--json"
        ];
      } else if (target.orcaSessionId) {
        args = ["agent", "send", normalizeOrcaSessionId(target.orcaSessionId), "/compact", "--json"];
      } else {
        return { ok: false, error: "No orcaSessionId or terminalHandle available for sendCompact" };
      }

      const { stdout } = await execFileAsync(this.cliCommand, args, {
        timeout: this.timeoutMs,
        maxBuffer: 1024 * 1024
      });
      return { ok: true, stdout: stdout.trim() };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }
}
