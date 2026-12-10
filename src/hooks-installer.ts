import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFile, ensureParentDir } from "./fs-utils.ts";
import type { HookStatusInfo } from "./protocol.ts";

export interface HookPathOptions {
  hooksPath?: string;
  backupDir?: string;
  nodeBinary?: string;
  hookScriptPath?: string;
  socketPath?: string;
  timeoutSeconds?: number;
}

export interface InstallHookResult {
  hooksPath: string;
  backupPath: string | null;
  command: string;
}

export interface UninstallHookResult {
  hooksPath: string;
  backupPath: string | null;
  removed: boolean;
}

export const HOOK_TOP_LEVEL_KEY = "auto-compact";

export function getDefaultHooksPath(homeDir?: string): string {
  if (homeDir !== undefined) {
    return path.join(homeDir, ".gemini", "config", "hooks.json");
  }
  const envPath = process.env.ORCA_PLUGIN_AUTO_COMPACT_HOOKS_PATH;
  if (envPath && envPath.trim().length > 0) {
    return path.resolve(envPath.trim());
  }
  return path.join(os.homedir(), ".gemini", "config", "hooks.json");
}

export function getDefaultBackupDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".local", "state", "orca-plugin-auto-compact");
}

export function getDefaultSocketPath(homeDir: string = os.homedir()): string {
  return path.join(getDefaultBackupDir(homeDir), "daemon.sock");
}

export function getDefaultHookScriptPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "hook.mjs");
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) {
      return false;
    }
    if (process.platform !== "win32") {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveNodeBinary(): string {
  const exeName = process.platform === "win32" ? "node.exe" : "node";
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  if (/^node(\.exe)?$/i.test(path.basename(process.execPath)) && isExecutableFile(process.execPath)) {
    return process.execPath;
  }

  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  return "node";
}

function quoteShellArg(arg: string): string {
  return /^[A-Za-z0-9_./:-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function formatHookCommand(
  nodeBinary: string,
  hookScriptPath: string,
  socketPath: string
): string {
  return `${quoteShellArg(nodeBinary)} ${quoteShellArg(hookScriptPath)} --socket ${quoteShellArg(socketPath)}`;
}

function readHooksJsonObject(hooksPath: string): {
  exists: boolean;
  mode: number;
  rawText: string;
  data: Record<string, unknown>;
} {
  if (!fs.existsSync(hooksPath)) {
    return { exists: false, mode: 0o600, rawText: "", data: {} };
  }
  const mode = fs.statSync(hooksPath).mode & 0o777;
  const rawText = fs.readFileSync(hooksPath, "utf8");
  const parsed: unknown = JSON.parse(rawText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid hooks.json at ${hooksPath}: expected top-level JSON object`);
  }
  return { exists: true, mode, rawText, data: parsed as Record<string, unknown> };
}

function writeBackup(rawText: string, backupDir: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  ensureParentDir(path.join(backupDir, "placeholder"));
  for (let attempt = 0; attempt < 10; attempt++) {
    const suffix = `${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    const backupPath = path.join(backupDir, `hooks.json.bak.${stamp}.${suffix}`);
    try {
      const fd = fs.openSync(
        backupPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
        0o600
      );
      try {
        fs.writeSync(fd, rawText);
      } finally {
        fs.closeSync(fd);
      }
      return backupPath;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
    }
  }
  throw new Error(`Failed to allocate unique backup filename in ${backupDir}`);
}

function extractFirstHookCommand(section: unknown, eventName: "PreInvocation" | "Stop"): string | null {
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    return null;
  }
  const entries = (section as Record<string, unknown>)[eventName];
  if (!Array.isArray(entries) || entries.length === 0) {
    return null;
  }
  const first = entries[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) {
    return null;
  }
  const cmd = (first as Record<string, unknown>).command;
  return typeof cmd === "string" && cmd.trim().length > 0 ? cmd.trim() : null;
}

function splitShellWords(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && i + 1 < command.length) {
        i += 1;
        current += command[i]!;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i += 1;
      current += command[i]!;
      hasToken = true;
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    args.push(current);
  }
  return args;
}

function commandMatchesTarget(
  command: string | null,
  expectedHookScriptPath: string,
  expectedSocketPath: string
): boolean {
  if (!command) {
    return false;
  }
  const words = splitShellWords(command);
  if (words.length < 3) {
    return false;
  }
  const scriptArg = words[1];
  if (!scriptArg || path.resolve(scriptArg) !== path.resolve(expectedHookScriptPath)) {
    return false;
  }
  for (let i = 2; i < words.length; i++) {
    if (words[i] === "--socket" && i + 1 < words.length) {
      return path.resolve(words[i + 1]!) === path.resolve(expectedSocketPath);
    }
    if (words[i]?.startsWith("--socket=")) {
      return path.resolve(words[i]!.slice("--socket=".length)) === path.resolve(expectedSocketPath);
    }
  }
  return false;
}

export function inspectHookStatus(options: HookPathOptions = {}): HookStatusInfo {
  const hooksPath = options.hooksPath ?? getDefaultHooksPath();
  const nodeBinary = options.nodeBinary ?? resolveNodeBinary();
  const hookScriptPath = options.hookScriptPath ?? getDefaultHookScriptPath();
  const socketPath = options.socketPath ?? getDefaultSocketPath();
  const expectedCommand = formatHookCommand(nodeBinary, hookScriptPath, socketPath);

  if (!fs.existsSync(hooksPath)) {
    return {
      status: "not_installed",
      hooksPath,
      currentCommand: null,
      expectedCommand,
      reason: `Hooks file not found at ${hooksPath}`
    };
  }

  let data: Record<string, unknown>;
  try {
    ({ data } = readHooksJsonObject(hooksPath));
  } catch (err) {
    return {
      status: "not_installed",
      hooksPath,
      currentCommand: null,
      expectedCommand,
      reason: err instanceof Error ? err.message : String(err)
    };
  }

  if (!Object.prototype.hasOwnProperty.call(data, HOOK_TOP_LEVEL_KEY)) {
    return {
      status: "not_installed",
      hooksPath,
      currentCommand: null,
      expectedCommand,
      reason: `No "${HOOK_TOP_LEVEL_KEY}" entry in ${hooksPath}`
    };
  }

  const section = data[HOOK_TOP_LEVEL_KEY];
  const preCmd = extractFirstHookCommand(section, "PreInvocation");
  const stopCmd = extractFirstHookCommand(section, "Stop");
  const currentCommand = stopCmd ?? preCmd;

  if (
    commandMatchesTarget(preCmd, hookScriptPath, socketPath) &&
    commandMatchesTarget(stopCmd, hookScriptPath, socketPath)
  ) {
    return {
      status: "installed",
      hooksPath,
      currentCommand,
      expectedCommand,
      reason: "PreInvocation and Stop hooks point to this plugin's hook script and socket."
    };
  }

  return {
    status: "pointing_elsewhere",
    hooksPath,
    currentCommand,
    expectedCommand,
    reason: currentCommand
      ? `"${HOOK_TOP_LEVEL_KEY}" exists in ${hooksPath} but points to a different command or socket.`
      : `"${HOOK_TOP_LEVEL_KEY}" exists in ${hooksPath} with incomplete PreInvocation/Stop entries.`
  };
}

export function installHook(options: HookPathOptions = {}): InstallHookResult {
  const hooksPath = options.hooksPath ?? getDefaultHooksPath();
  const backupDir = options.backupDir ?? getDefaultBackupDir();
  const nodeBinary = options.nodeBinary ?? resolveNodeBinary();
  const hookScriptPath = options.hookScriptPath ?? getDefaultHookScriptPath();
  const socketPath = options.socketPath ?? getDefaultSocketPath();
  const timeout = options.timeoutSeconds ?? 5;

  const { exists, mode, rawText, data } = readHooksJsonObject(hooksPath);
  const backupPath = exists ? writeBackup(rawText, backupDir) : null;

  const command = formatHookCommand(nodeBinary, hookScriptPath, socketPath);
  data[HOOK_TOP_LEVEL_KEY] = {
    PreInvocation: [
      {
        type: "command",
        command,
        timeout
      }
    ],
    Stop: [
      {
        type: "command",
        command,
        timeout
      }
    ]
  };

  atomicWriteFile(hooksPath, `${JSON.stringify(data, null, 2)}\n`, mode);
  return { hooksPath, backupPath, command };
}

export function uninstallHook(options: Pick<HookPathOptions, "hooksPath" | "backupDir"> = {}): UninstallHookResult {
  const hooksPath = options.hooksPath ?? getDefaultHooksPath();
  const backupDir = options.backupDir ?? getDefaultBackupDir();

  const { exists, mode, rawText, data } = readHooksJsonObject(hooksPath);
  if (!exists) {
    return { hooksPath, backupPath: null, removed: false };
  }

  const hasKey = Object.prototype.hasOwnProperty.call(data, HOOK_TOP_LEVEL_KEY);
  if (!hasKey) {
    return { hooksPath, backupPath: null, removed: false };
  }

  const backupPath = writeBackup(rawText, backupDir);
  delete data[HOOK_TOP_LEVEL_KEY];
  atomicWriteFile(hooksPath, `${JSON.stringify(data, null, 2)}\n`, mode);
  return { hooksPath, backupPath, removed: true };
}
