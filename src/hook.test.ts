import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, describe, test } from "orca/testing";
import { parseHookCliArgs, processHookInput } from "../scripts/hook.mjs";
import { resolveNodeBinary } from "./hooks-installer.ts";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oac-plugin-hook-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("scripts/hook.mjs", () => {
  test("parses --socket <path> and --socket=<path> arguments", () => {
    assert.deepEqual(parseHookCliArgs(["--socket", "/tmp/a.sock"]), {
      socketPath: "/tmp/a.sock"
    });
    assert.deepEqual(parseHookCliArgs(["--socket=/tmp/b.sock"]), {
      socketPath: "/tmp/b.sock"
    });
    assert.deepEqual(parseHookCliArgs([]), { socketPath: null });
  });

  test("fails open quickly when daemon socket is missing", async () => {
    const missingSock = path.join(makeTempDir(), "missing.sock");
    const start = Date.now();
    const stopOut = await processHookInput(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId: "conv-1",
        transcriptPath: "/tmp/t.jsonl",
        fullyIdle: true
      }),
      { socketPath: missingSock, socketTimeoutMs: 5000 }
    );
    assert.equal(stopOut, '{"decision":""}');
    assert.ok(Date.now() - start < 2500);

    const preOut = await processHookInput(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "conv-1",
        invocationNum: 0
      }),
      { socketPath: missingSock, socketTimeoutMs: 5000 }
    );
    assert.equal(preOut, "{}");
  });

  test("skips socket connection when PreInvocation invocationNum > 0", async () => {
    const dir = makeTempDir();
    const sockPath = path.join(dir, "test.sock");
    let connections = 0;

    const server = net.createServer((socket) => {
      connections += 1;
      socket.end();
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    try {
      const out = await processHookInput(
        JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "conv-1",
          invocationNum: 2
        }),
        { socketPath: sockPath }
      );
      assert.equal(out, "{}");
      assert.equal(connections, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("delivers IPC message and emits strict single-line protojson when spawned with --socket", async () => {
    const dir = makeTempDir();
    const sockPath = path.join(dir, "ipc.sock");
    const received: Record<string, unknown>[] = [];

    const server = net.createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (buf.includes("\n")) {
          received.push(JSON.parse(buf.trim()) as Record<string, unknown>);
          socket.end('{"ok":true}\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    const hookScript = path.resolve(process.cwd(), "scripts", "hook.mjs");
    const nodeBin = resolveNodeBinary();

    const runSpawn = (stdinText: string, socketArg: string) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = execFile(
          nodeBin,
          [hookScript, "--socket", socketArg],
          { timeout: 3000 },
          (err, stdout, stderr) => {
            if (err && typeof (err as { code?: unknown }).code !== "number") {
              reject(err);
              return;
            }
            resolve({
              code: err ? ((err as { code?: number }).code ?? 1) : 0,
              stdout,
              stderr
            });
          }
        );
        child.stdin?.end(stdinText);
      });

    try {
      const stopRes = await runSpawn(
        JSON.stringify({
          hookEventName: "Stop",
          conversationId: "conv-spawn",
          transcriptPath: "/tmp/none.jsonl",
          fullyIdle: true
        }),
        sockPath
      );
      assert.equal(stopRes.code, 0);
      assert.equal(stopRes.stdout, '{"decision":""}\n');
      assert.equal(received.length, 1);
      assert.equal(received[0]?.event, "stop");
      assert.equal(received[0]?.conversationId, "conv-spawn");

      const preRes = await runSpawn(
        JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: "conv-spawn",
          invocationNum: 0
        }),
        path.join(dir, "missing.sock")
      );
      assert.equal(preRes.code, 0);
      assert.equal(preRes.stdout, "{}\n");

      const badRes = await runSpawn("{broken json", path.join(dir, "missing.sock"));
      assert.equal(badRes.code, 0);
      assert.equal(badRes.stdout, "{}\n");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
