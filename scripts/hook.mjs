import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SOCKET_TIMEOUT_MS = 300;
const DEFAULT_STDIN_TIMEOUT_MS = 250;

export function getDefaultPluginSocketPath(homeDir = os.homedir()) {
  const envSock = process.env.ORCA_PLUGIN_AUTO_COMPACT_SOCKET;
  if (typeof envSock === "string" && envSock.trim().length > 0) {
    const trimmed = envSock.trim();
    if (trimmed === "~") return homeDir;
    if (trimmed.startsWith("~/")) return path.join(homeDir, trimmed.slice(2));
    return trimmed;
  }
  return path.join(homeDir, ".local", "state", "orca-plugin-auto-compact", "daemon.sock");
}

export function parseHookCliArgs(argv = process.argv.slice(2)) {
  let socketPath = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--socket" && i + 1 < argv.length) {
      const next = argv[i + 1];
      if (typeof next === "string" && next.trim().length > 0) {
        socketPath = next.trim();
      }
      i += 1;
    } else if (typeof arg === "string" && arg.startsWith("--socket=")) {
      const val = arg.slice("--socket=".length).trim();
      if (val.length > 0) {
        socketPath = val;
      }
    }
  }
  return { socketPath };
}

export function sendSocketMessageFireAndWait(
  socketPath,
  payload,
  timeoutMs = DEFAULT_SOCKET_TIMEOUT_MS
) {
  return new Promise((resolve) => {
    let settled = false;
    let client = null;

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (client && !client.destroyed) {
        client.destroy();
      }
      resolve(ok);
    };

    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();

    try {
      client = net.createConnection({ path: socketPath });
    } catch {
      finish(false);
      return;
    }

    let buffer = "";
    client.once("connect", () => {
      try {
        client?.write(`${JSON.stringify(payload)}\n`);
      } catch {
        finish(false);
      }
    });

    client.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("\n")) {
        finish(true);
      }
    });

    client.once("close", () => finish(buffer.length > 0));
    client.once("error", () => finish(false));
  });
}

export async function processHookInput(rawStdin, deps = {}) {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => Date.now());
  const timeoutMs = deps.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS;

  let input = null;
  try {
    const parsed = JSON.parse(rawStdin);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      input = parsed;
    }
  } catch {
    return "{}";
  }

  if (!input) {
    return "{}";
  }

  const hookEventName = typeof input.hookEventName === "string" ? input.hookEventName : "";
  const stdoutResponse = hookEventName === "Stop" ? '{"decision":""}' : "{}";

  try {
    if (hookEventName === "PreInvocation") {
      if (input.invocationNum !== 0) {
        return stdoutResponse;
      }
      const conversationId =
        typeof input.conversationId === "string" ? input.conversationId.trim() : "";
      const orcaSessionId =
        typeof env.ORCA_AGENT_SESSION_ID === "string" && env.ORCA_AGENT_SESSION_ID.trim().length > 0
          ? env.ORCA_AGENT_SESSION_ID.trim()
          : null;

      if (conversationId || orcaSessionId) {
        const socketPath = deps.socketPath ?? getDefaultPluginSocketPath();
        await sendSocketMessageFireAndWait(
          socketPath,
          {
            event: "turn_start",
            conversationId,
            orcaSessionId,
            receivedAtMs: now()
          },
          timeoutMs
        );
      }
      return stdoutResponse;
    }

    if (hookEventName === "Stop") {
      const conversationId =
        typeof input.conversationId === "string" ? input.conversationId.trim() : "";
      const transcriptPath =
        typeof input.transcriptPath === "string" ? input.transcriptPath.trim() : "";
      if (conversationId && transcriptPath) {
        const socketPath = deps.socketPath ?? getDefaultPluginSocketPath();
        const orcaSessionId =
          typeof env.ORCA_AGENT_SESSION_ID === "string" && env.ORCA_AGENT_SESSION_ID.trim().length > 0
            ? env.ORCA_AGENT_SESSION_ID.trim()
            : null;
        const terminalHandle =
          typeof env.ORCA_TERMINAL_HANDLE === "string" && env.ORCA_TERMINAL_HANDLE.trim().length > 0
            ? env.ORCA_TERMINAL_HANDLE.trim()
            : null;
        const workspacePaths = Array.isArray(input.workspacePaths)
          ? input.workspacePaths.filter((p) => typeof p === "string")
          : [];
        const cwd =
          typeof input.cwd === "string" && input.cwd.trim().length > 0 ? input.cwd.trim() : null;
        const terminationReason =
          typeof input.terminationReason === "string" ? input.terminationReason : null;

        await sendSocketMessageFireAndWait(
          socketPath,
          {
            event: "stop",
            conversationId,
            transcriptPath,
            orcaSessionId,
            terminalHandle,
            workspacePaths,
            cwd,
            fullyIdle: Boolean(input.fullyIdle),
            terminationReason,
            receivedAtMs: now()
          },
          timeoutMs
        );
      }
      return stdoutResponse;
    }
  } catch {
    return stdoutResponse;
  }

  return stdoutResponse;
}

function readStdinBounded(timeoutMs = DEFAULT_STDIN_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners("data");
      process.stdin.removeAllListeners("end");
      process.stdin.removeAllListeners("error");
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const timer = setTimeout(finish, timeoutMs);
    timer.unref();

    process.stdin.on("data", (chunk) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    process.stdin.once("end", finish);
    process.stdin.once("error", finish);
    process.stdin.resume();
  });
}

function isDirectExecution(importMetaUrl) {
  const arg1 = process.argv[1];
  if (!arg1) {
    return false;
  }
  const modulePath = fileURLToPath(importMetaUrl);
  try {
    return fs.realpathSync(arg1) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(arg1) === path.resolve(modulePath);
  }
}

async function main() {
  let output = "{}";
  try {
    const { socketPath } = parseHookCliArgs(process.argv.slice(2));
    const raw = await readStdinBounded();
    output = await processHookInput(raw, {
      socketPath: socketPath ?? getDefaultPluginSocketPath()
    });
  } catch {
    output = "{}";
  }
  process.stdout.write(`${output}\n`);
}

if (isDirectExecution(import.meta.url)) {
  main()
    .then(() => {
      process.exit(0);
    })
    .catch(() => {
      process.stdout.write("{}\n");
      process.exit(0);
    });
}
