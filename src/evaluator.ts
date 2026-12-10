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
  workspace?: string | null;
  repo?: string | null;
  workspacePaths?: string[];
  requireKnownWorkspace?: boolean;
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

function matchesWorkspaceRule(
  ruleEntry: string,
  candidates: string[],
  workspacePaths: string[]
): boolean {
  const normalizedRule = ruleEntry.trim();
  if (!normalizedRule) {
    return false;
  }
  if (candidates.includes(normalizedRule)) {
    return true;
  }
  const cleanPrefix = normalizedRule.endsWith(path.sep)
    ? normalizedRule.slice(0, -1)
    : normalizedRule;
  for (const wp of workspacePaths) {
    const cleanWp = wp.endsWith(path.sep) ? wp.slice(0, -1) : wp;
    if (cleanWp === cleanPrefix || cleanWp.startsWith(`${cleanPrefix}${path.sep}`)) {
      return true;
    }
  }
  return false;
}

export function checkWorkspaceFilter(
  ctx: Pick<EvaluationContext, "workspace" | "repo" | "workspacePaths" | "requireKnownWorkspace">,
  config: Pick<LoadedConfig, "excludeWorkspaces" | "includeWorkspaces">
): { allowed: true } | { allowed: false; reason: "workspace_excluded" | "workspace_not_included"; detail: string } {
  const workspacePaths = (ctx.workspacePaths ?? []).filter((p) => typeof p === "string" && p.length > 0);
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
