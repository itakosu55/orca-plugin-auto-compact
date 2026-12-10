import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, describe, test } from "orca/testing";
import { isCompactUserInput, parseTranscript } from "./transcript.ts";

const tmpDirs: string[] = [];

function makeTempFile(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oac-plugin-transcript-"));
  tmpDirs.push(dir);
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("isCompactUserInput", () => {
  test("recognizes wrapped and plain /compact inputs", () => {
    assert.equal(
      isCompactUserInput(
        "<USER_REQUEST>\n/compact\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>"
      ),
      true
    );
    assert.equal(isCompactUserInput("  /compact \n"), true);
    assert.equal(
      isCompactUserInput("<USER_REQUEST>\nPlease fix /compact bug\n</USER_REQUEST>"),
      false
    );
    assert.equal(isCompactUserInput(null), false);
  });
});

describe("parseTranscript", () => {
  test("returns exists=false for missing file or directory", async () => {
    const missing = path.join(os.tmpdir(), "definitely-does-not-exist-oac-plugin.jsonl");
    const res = await parseTranscript(missing);
    assert.equal(res.exists, false);
    assert.equal(res.userTurns, 0);
    assert.equal(res.lastPlanner, null);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oac-plugin-dir-"));
    tmpDirs.push(dir);
    const dirRes = await parseTranscript(dir);
    assert.equal(dirRes.exists, false);
  });

  test("parses turns, excludes /compact, sums context tokens, and ignores corrupt trailing lines", async () => {
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-12-10T01:00:00Z",
        content: "<USER_REQUEST>\nHello\n</USER_REQUEST>"
      }),
      "",
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-10T01:00:05Z",
        model: "gemini-4-neon-high",
        input_tokens: 10000,
        cache_read_tokens: 150000,
        output_tokens: 400
      }),
      JSON.stringify({
        step_index: 2,
        type: "USER_INPUT",
        created_at: "2026-12-10T01:01:00Z",
        content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>"
      }),
      JSON.stringify({
        step_index: 3,
        type: "CHECKPOINT",
        created_at: "2026-12-10T01:01:02Z",
        input_tokens: 2000,
        cache_read_tokens: 120000
      }),
      JSON.stringify({
        step_index: 4,
        type: "USER_INPUT",
        created_at: "2026-12-10T01:05:00Z",
        content: "<USER_REQUEST>\nSecond real turn\n</USER_REQUEST>"
      }),
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-10T01:05:10Z",
        model: "gemini-4-neon-high",
        input_tokens: 12000,
        cache_read_tokens: 180000,
        output_tokens: 650
      }),
      '{"step_index": 6, "type": "GENERIC", "truncated'
    ].join("\n");

    const filePath = makeTempFile("transcript.jsonl", lines);
    const res = await parseTranscript(filePath);

    assert.equal(res.exists, true);
    assert.equal(res.userTurns, 2);
    assert.equal(res.lastUserInputStepIndex, 4);
    assert.equal(res.lastStepType, "PLANNER_RESPONSE");
    assert.equal(res.lastStepIndex, 5);
    assert.equal(res.hasCheckpointAfterLastUserInput, false);
    assert.equal(res.parseErrors, 1);
    assert.deepEqual(res.lastPlanner, {
      stepIndex: 5,
      model: "gemini-4-neon-high",
      inputTokens: 12000,
      cacheReadTokens: 180000,
      outputTokens: 650,
      contextTokens: 192000,
      createdAtMs: Date.parse("2026-12-10T01:05:10Z"),
      createdAtIso: "2026-12-10T01:05:10Z"
    });
  });

  test("detects checkpoint after last real user input", async () => {
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nTurn 1\n</USER_REQUEST>"
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-10T01:00:05Z",
        model: "gemini-4-carbon-high",
        input_tokens: 1000,
        cache_read_tokens: 200000
      }),
      JSON.stringify({
        step_index: 2,
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>"
      }),
      JSON.stringify({
        step_index: 3,
        type: "CHECKPOINT",
        created_at: "2026-12-10T01:25:00Z"
      })
    ].join("\n");

    const filePath = makeTempFile("transcript.jsonl", lines);
    const res = await parseTranscript(filePath);
    assert.equal(res.userTurns, 1);
    assert.equal(res.hasCheckpointAfterLastUserInput, true);
    assert.equal(res.lastStepType, "CHECKPOINT");
  });
});
