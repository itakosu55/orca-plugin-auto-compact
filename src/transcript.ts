import fs from "node:fs";
import readline from "node:readline";

export interface PlannerSnapshot {
  stepIndex: number;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  contextTokens: number;
  createdAtMs: number;
  createdAtIso: string;
}

export interface TranscriptSummary {
  exists: boolean;
  userTurns: number;
  lastUserInputStepIndex: number | null;
  lastStepType: string | null;
  lastStepIndex: number | null;
  hasCheckpointAfterLastUserInput: boolean;
  lastPlanner: PlannerSnapshot | null;
  parseErrors: number;
  totalLines: number;
}

const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;

/**
 * Checks whether a `USER_INPUT` content payload is a `/compact` command invocation
 * rather than a real user turn.
 */
export function isCompactUserInput(content: unknown): boolean {
  if (typeof content !== "string") {
    return false;
  }
  const match = USER_REQUEST_RE.exec(content);
  const inner = match?.[1] !== undefined ? match[1] : content;
  return inner.trim() === "/compact";
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Streams and parses an Antigravity `transcript.jsonl` file, ignoring empty or
 * truncated/corrupt lines and returning summarized session metrics.
 */
export async function parseTranscript(transcriptPath: string): Promise<TranscriptSummary> {
  const emptySummary: TranscriptSummary = {
    exists: false,
    userTurns: 0,
    lastUserInputStepIndex: null,
    lastStepType: null,
    lastStepIndex: null,
    hasCheckpointAfterLastUserInput: false,
    lastPlanner: null,
    parseErrors: 0,
    totalLines: 0
  };

  if (!transcriptPath) {
    return emptySummary;
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return emptySummary;
  }
  if (!stat.isFile()) {
    return emptySummary;
  }

  let userTurns = 0;
  let lastUserInputStepIndex: number | null = null;
  let lastCheckpointStepIndex: number | null = null;
  let lastStepType: string | null = null;
  let lastStepIndex: number | null = null;
  let lastPlanner: PlannerSnapshot | null = null;
  let parseErrors = 0;
  let totalLines = 0;
  let validEntryIndex = 0;
  let readFailed = false;

  const stream = fs.createReadStream(transcriptPath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  const onReadError = () => {
    readFailed = true;
    rl.close();
    stream.destroy();
  };
  stream.once("error", onReadError);
  rl.once("error", onReadError);

  try {
    for await (const rawLine of rl) {
      if (readFailed) {
        break;
      }
      totalLines += 1;
      const line = rawLine.trim();
      if (line.length === 0) {
        continue;
      }

      let obj: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          parseErrors += 1;
          continue;
        }
        obj = parsed as Record<string, unknown>;
      } catch {
        parseErrors += 1;
        continue;
      }

      const stepIndex =
        typeof obj.step_index === "number" && Number.isFinite(obj.step_index)
          ? obj.step_index
          : validEntryIndex;
      validEntryIndex += 1;

      const stepType = typeof obj.type === "string" ? obj.type : null;
      if (stepType !== null) {
        lastStepType = stepType;
      }
      lastStepIndex = stepIndex;

      if (stepType === "USER_INPUT") {
        if (!isCompactUserInput(obj.content)) {
          userTurns += 1;
          lastUserInputStepIndex = stepIndex;
        }
      } else if (stepType === "CHECKPOINT") {
        lastCheckpointStepIndex = stepIndex;
      } else if (stepType === "PLANNER_RESPONSE") {
        const model = typeof obj.model === "string" ? obj.model.trim() : "";
        const createdAtIso = typeof obj.created_at === "string" ? obj.created_at : "";
        const createdAtMs = Date.parse(createdAtIso);
        if (model.length > 0 && Number.isFinite(createdAtMs)) {
          const inputTokens = asFiniteNumber(obj.input_tokens, 0);
          const cacheReadTokens = asFiniteNumber(obj.cache_read_tokens, 0);
          const outputTokens = asFiniteNumber(obj.output_tokens, 0);
          lastPlanner = {
            stepIndex,
            model,
            inputTokens,
            cacheReadTokens,
            outputTokens,
            contextTokens: inputTokens + cacheReadTokens,
            createdAtMs,
            createdAtIso
          };
        }
      }
    }
  } catch {
    readFailed = true;
  } finally {
    stream.removeListener("error", onReadError);
    rl.removeListener("error", onReadError);
    rl.close();
    stream.destroy();
  }

  if (readFailed) {
    return emptySummary;
  }

  const hasCheckpointAfterLastUserInput =
    lastStepType === "CHECKPOINT" ||
    (lastCheckpointStepIndex !== null &&
      (lastUserInputStepIndex === null || lastCheckpointStepIndex > lastUserInputStepIndex));

  return {
    exists: true,
    userTurns,
    lastUserInputStepIndex,
    lastStepType,
    lastStepIndex,
    hasCheckpointAfterLastUserInput,
    lastPlanner,
    parseErrors,
    totalLines
  };
}
