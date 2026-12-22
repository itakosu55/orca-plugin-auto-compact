import path from "node:path";
import type { CompiledRule, LoadedConfig } from "./config.ts";
import type { TranscriptSummary } from "./transcript.ts";

export interface SessionCompactionState {
  lastCompactedPlannerStepIndex?: number | null;
  lastCompactedUserTurnStepIndex?: number | null;
  lastDryRunPlannerStepIndex?: number | null;
}

export interface EvaluationContext {
  fullyIdle: boolean;
  nowMs: number;
  orcaSessionId?: string | null;
  workspace?: string | null;
  repo?: string | null;
  workspacePaths?: string[];
  requireKnownWorkspace?: boolean;
  deferUnmatchedInclude?: boolean;
  sessionState?: SessionCompactionState | null;
}

export type SkipReason =
  | "transcript_missing"
  | "not_fully_idle"
  | "no_planner_response"
  | "model_not_matched"
  | "below_min_turns"
  | "below_token_threshold"
  | "already_compacted"
  | "already_compacted_in_state"
  | "already_dry_run_handled"
  | "session_not_included"
  | "workspace_excluded"
  | "workspace_not_included"
  | "stale_past_ttl";

export type EvaluationResult =
  | {
      action: "skip";
      reason: SkipReason;
      detail?: string;
      matchedRule?: CompiledRule;
    }
  | {
      action: "schedule" | "fire";
      rule: CompiledRule;
      fireAtMs: number;
      expiresAtMs: number;
      anchorMs: number;
    };

function normalizeRulePath(value: string): string {
  const trimmed = value.trim();
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : trimmed;
  return resolved.length > 1 && resolved.endsWith(path.sep) ? resolved.slice(0, -1) : resolved;
}

function matchesWorkspaceRule(
  ruleEntry: string,
  candidates: string[],
  workspacePaths: string[]
): boolean {
  const normalizedRule = ruleEntry.trim();
  if (!normalizedRule) {
    return false;
  }
  const cleanPrefix = normalizeRulePath(normalizedRule);
  if (candidates.includes(normalizedRule) || candidates.includes(cleanPrefix)) {
    return true;
  }
  for (const wp of workspacePaths) {
    const cleanWp = normalizeRulePath(wp);
    if (cleanWp === cleanPrefix || cleanWp.startsWith(`${cleanPrefix}${path.sep}`)) {
      return true;
    }
  }
  return false;
}

function normalizeSessionId(id: string | null | undefined): string | null {
  if (typeof id !== "string") {
    return null;
  }
  const trimmed = id.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const bare = trimmed.startsWith("orca_session_id:")
    ? trimmed.slice("orca_session_id:".length).trim()
    : trimmed;
  return bare.length > 0 ? bare : null;
}

export function checkSessionFilter(
  ctx: Pick<EvaluationContext, "orcaSessionId">,
  config: Pick<LoadedConfig, "includeSessions">
): { allowed: true } | { allowed: false; reason: "session_not_included"; detail: string } {
  if (config.includeSessions.length === 0) {
    return { allowed: true };
  }
  const sessionId = normalizeSessionId(ctx.orcaSessionId);
  if (!sessionId) {
    return {
      allowed: false,
      reason: "session_not_included",
      detail: "orcaSessionId unavailable while includeSessions is non-empty"
    };
  }
  const included = config.includeSessions.some((entry) => normalizeSessionId(entry) === sessionId);
  if (!included) {
    return {
      allowed: false,
      reason: "session_not_included",
      detail: `orcaSessionId (${sessionId}) not in includeSessions`
    };
  }
  return { allowed: true };
}

export function checkWorkspaceFilter(
  ctx: Pick<
    EvaluationContext,
    "workspace" | "repo" | "workspacePaths" | "requireKnownWorkspace" | "deferUnmatchedInclude"
  >,
  config: Pick<LoadedConfig, "excludeWorkspaces" | "includeWorkspaces">
): { allowed: true } | { allowed: false; reason: "workspace_excluded" | "workspace_not_included"; detail: string } {
  const workspacePaths = (ctx.workspacePaths ?? [])
    .filter((p) => typeof p === "string" && p.trim().length > 0)
    .map((p) => normalizeRulePath(p));
  const candidates: string[] = [];

  if (ctx.workspace && ctx.workspace.trim().length > 0) {
    candidates.push(ctx.workspace.trim());
  }
  if (ctx.repo && ctx.repo.trim().length > 0) {
    candidates.push(ctx.repo.trim());
  }
  for (const wp of workspacePaths) {
    candidates.push(wp);
    const base = path.basename(wp);
    if (base.length > 0) {
      candidates.push(base);
    }
  }

  if (candidates.length === 0) {
    if (ctx.requireKnownWorkspace && config.includeWorkspaces.length > 0) {
      return {
        allowed: false,
        reason: "workspace_not_included",
        detail: "workspace metadata unavailable while includeWorkspaces is non-empty"
      };
    }
    return { allowed: true };
  }

  for (const excluded of config.excludeWorkspaces) {
    if (matchesWorkspaceRule(excluded, candidates, workspacePaths)) {
      return {
        allowed: false,
        reason: "workspace_excluded",
        detail: `matched excludeWorkspaces entry "${excluded}"`
      };
    }
  }

  if (config.includeWorkspaces.length > 0) {
    const included = config.includeWorkspaces.some((entry) =>
      matchesWorkspaceRule(entry, candidates, workspacePaths)
    );
    if (!included) {
      if (ctx.deferUnmatchedInclude) {
        return { allowed: true };
      }
      return {
        allowed: false,
        reason: "workspace_not_included",
        detail: `workspace (${candidates.join(", ")}) not in includeWorkspaces`
      };
    }
  }

  return { allowed: true };
}

/**
 * Pure decision function evaluating whether an idle Antigravity session should be
 * skipped, scheduled for future compaction, or compacted immediately.
 */
export function evaluateTranscript(
  transcript: TranscriptSummary,
  config: LoadedConfig,
  ctx: EvaluationContext
): EvaluationResult {
  if (!transcript.exists) {
    return { action: "skip", reason: "transcript_missing" };
  }

  if (!ctx.fullyIdle) {
    return { action: "skip", reason: "not_fully_idle" };
  }

  const lastPlanner = transcript.lastPlanner;
  if (!lastPlanner) {
    return { action: "skip", reason: "no_planner_response" };
  }

  const matchedRule = config.compiledRules.find((rule) => rule.regex.test(lastPlanner.model));
  if (!matchedRule) {
    return {
      action: "skip",
      reason: "model_not_matched",
      detail: `model "${lastPlanner.model}" did not match any rule`
    };
  }

  if (transcript.userTurns < config.minUserTurns) {
    return {
      action: "skip",
      reason: "below_min_turns",
      matchedRule,
      detail: `userTurns=${transcript.userTurns} < minUserTurns=${config.minUserTurns}`
    };
  }

  if (lastPlanner.contextTokens < matchedRule.minContextTokens) {
    return {
      action: "skip",
      reason: "below_token_threshold",
      matchedRule,
      detail: `contextTokens=${lastPlanner.contextTokens} < minContextTokens=${matchedRule.minContextTokens}`
    };
  }

  if (transcript.hasCheckpointAfterLastUserInput) {
    return {
      action: "skip",
      reason: "already_compacted",
      matchedRule
    };
  }

  const sessionState = ctx.sessionState;
  if (sessionState) {
    if (
      sessionState.lastCompactedPlannerStepIndex === lastPlanner.stepIndex ||
      (transcript.lastUserInputStepIndex !== null &&
        sessionState.lastCompactedUserTurnStepIndex === transcript.lastUserInputStepIndex)
    ) {
      return {
        action: "skip",
        reason: "already_compacted_in_state",
        matchedRule
      };
    }
    if (config.dryRun && sessionState.lastDryRunPlannerStepIndex === lastPlanner.stepIndex) {
      return {
        action: "skip",
        reason: "already_dry_run_handled",
        matchedRule
      };
    }
  }

  const sessionCheck = checkSessionFilter(ctx, config);
  if (!sessionCheck.allowed) {
    return {
      action: "skip",
      reason: sessionCheck.reason,
      detail: sessionCheck.detail,
      matchedRule
    };
  }

  const wsCheck = checkWorkspaceFilter(ctx, config);
  if (!wsCheck.allowed) {
    return {
      action: "skip",
      reason: wsCheck.reason,
      detail: wsCheck.detail,
      matchedRule
    };
  }

  const anchorMs = lastPlanner.createdAtMs;
  const fireAtMs = anchorMs + matchedRule.idleMinutes * 60_000;
  const expiresAtMs = anchorMs + matchedRule.maxIdleMinutes * 60_000;

  if (ctx.nowMs > expiresAtMs) {
    return {
      action: "skip",
      reason: "stale_past_ttl",
      matchedRule,
      detail: `nowMs=${ctx.nowMs} > expiresAtMs=${expiresAtMs}`
    };
  }

  if (ctx.nowMs >= fireAtMs) {
    return {
      action: "fire",
      rule: matchedRule,
      fireAtMs,
      expiresAtMs,
      anchorMs
    };
  }

  return {
    action: "schedule",
    rule: matchedRule,
    fireAtMs,
    expiresAtMs,
    anchorMs
  };
}
