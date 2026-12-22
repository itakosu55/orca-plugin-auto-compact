import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome } from "./fs-utils.ts";
import { normalizeLanguageSetting, type LanguageSetting } from "./i18n.ts";
import type { RuleConfig } from "./protocol.ts";

export interface CompiledRule extends RuleConfig {
  regex: RegExp;
}

export interface AutoCompactConfig {
  dryRun: boolean;
  minUserTurns: number;
  checkIntervalSeconds: number;
  stateDir: string;
  socketPath: string;
  statePath: string;
  eventsLogPath: string;
  orcaCliCommand: string;
  rules: RuleConfig[];
  includeSessions: string[];
  excludeWorkspaces: string[];
  includeWorkspaces: string[];
}

export interface LoadedConfig extends AutoCompactConfig {
  compiledRules: CompiledRule[];
  configPath: string;
}

export interface PluginSettingsInput {
  dryRun?: unknown;
  language?: unknown;
  autoManageHook?: unknown;
  minUserTurns?: unknown;
  neonMinTokens?: unknown;
  neonIdleMinutes?: unknown;
  neonMaxIdleMinutes?: unknown;
  carbonMinTokens?: unknown;
  carbonIdleMinutes?: unknown;
  carbonMaxIdleMinutes?: unknown;
  customRulesJson?: unknown;
  includeSessions?: unknown;
  includeWorkspaces?: unknown;
  excludeWorkspaces?: unknown;
  notifyOnCompact?: unknown;
  orcaCliCommand?: unknown;
  stateDir?: unknown;
}

export interface ResolvedPluginConfig {
  config: LoadedConfig;
  language: LanguageSetting;
  autoManageHook: boolean;
  notifyOnCompact: boolean;
  configError: string | null;
}

export interface ResolveConfigOptions {
  homeDir?: string;
  checkIntervalSeconds?: number;
  socketPathOverride?: string;
  statePathOverride?: string;
  eventsLogPathOverride?: string;
}

export function getDefaultPluginStateDir(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".local", "state", "orca-plugin-auto-compact");
}

export function resolveDefaultOrcaCliCommand(homeDir: string = os.homedir()): string {
  const linuxShim = path.join(homeDir, ".config", "orca", "linux-orca-cli-shim", "orca");
  try {
    if (fs.existsSync(linuxShim)) {
      return linuxShim;
    }
  } catch {
    // Ignore stat errors and fall back to PATH lookup.
  }
  return "orca";
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asInteger(value: unknown, fallback: number, min: number): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= min) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isInteger(parsed) && parsed >= min) {
      return parsed;
    }
  }
  return fallback;
}

function asPositiveNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return fallback;
}

export function parseWorkspaceList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  if (typeof raw !== "string") {
    return [];
  }
  return raw
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function parseSessionIdList(raw: unknown): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of parseWorkspaceList(raw)) {
    const bare = entry.startsWith("orca_session_id:")
      ? entry.slice("orca_session_id:".length).trim()
      : entry;
    if (bare.length > 0 && !seen.has(bare)) {
      seen.add(bare);
      result.push(bare);
    }
  }
  return result;
}

function compileRule(raw: unknown, index: number): CompiledRule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`customRulesJson[${index}]: expected object`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.name !== "string" || obj.name.trim().length === 0) {
    throw new Error(`customRulesJson[${index}].name: expected non-empty string`);
  }
  if (typeof obj.modelPattern !== "string" || obj.modelPattern.trim().length === 0) {
    throw new Error(`customRulesJson[${index}].modelPattern: expected non-empty string`);
  }
  const name = obj.name.trim();
  const modelPattern = obj.modelPattern.trim();
  let regex: RegExp;
  try {
    regex = new RegExp(modelPattern);
  } catch (err) {
    throw new Error(
      `customRulesJson[${index}].modelPattern (${modelPattern}): ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (
    typeof obj.minContextTokens !== "number" ||
    !Number.isInteger(obj.minContextTokens) ||
    obj.minContextTokens < 0
  ) {
    throw new Error(`customRulesJson[${index}].minContextTokens: expected integer >= 0`);
  }
  if (typeof obj.idleMinutes !== "number" || !Number.isFinite(obj.idleMinutes) || obj.idleMinutes <= 0) {
    throw new Error(`customRulesJson[${index}].idleMinutes: expected number > 0`);
  }
  if (
    typeof obj.maxIdleMinutes !== "number" ||
    !Number.isFinite(obj.maxIdleMinutes) ||
    obj.maxIdleMinutes <= 0
  ) {
    throw new Error(`customRulesJson[${index}].maxIdleMinutes: expected number > 0`);
  }
  if (obj.maxIdleMinutes < obj.idleMinutes) {
    throw new Error(
      `customRulesJson[${index}] ("${name}"): maxIdleMinutes (${obj.maxIdleMinutes}) must be >= idleMinutes (${obj.idleMinutes})`
    );
  }

  return {
    name,
    modelPattern,
    minContextTokens: obj.minContextTokens,
    idleMinutes: obj.idleMinutes,
    maxIdleMinutes: obj.maxIdleMinutes,
    regex
  };
}

function parseCustomRules(rawJson: unknown): { rules: CompiledRule[]; error: string | null } {
  if (typeof rawJson !== "string" || rawJson.trim().length === 0) {
    return { rules: [], error: null };
  }
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) {
      return { rules: [], error: "customRulesJson must be a JSON array" };
    }
    const compiled = parsed.map((entry, idx) => compileRule(entry, idx));
    return { rules: compiled, error: null };
  } catch (err) {
    return {
      rules: [],
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export function resolveConfigFromSettings(
  rawSettings: PluginSettingsInput = {},
  options: ResolveConfigOptions = {}
): ResolvedPluginConfig {
  const homeDir = options.homeDir ?? os.homedir();
  const errors: string[] = [];

  const dryRun = asBoolean(rawSettings.dryRun, true);
  const language = normalizeLanguageSetting(rawSettings.language);
  const autoManageHook = asBoolean(rawSettings.autoManageHook, false);
  const notifyOnCompact = asBoolean(rawSettings.notifyOnCompact, true);
  const minUserTurns = asInteger(rawSettings.minUserTurns, 2, 1);
  const checkIntervalSeconds = asPositiveNumber(options.checkIntervalSeconds, 15);

  const neonMinTokens = asInteger(rawSettings.neonMinTokens, 150_000, 0);
  const neonIdleMinutes = asPositiveNumber(rawSettings.neonIdleMinutes, 20);
  let neonMaxIdleMinutes = asPositiveNumber(rawSettings.neonMaxIdleMinutes, 28);
  if (neonMaxIdleMinutes < neonIdleMinutes) {
    errors.push(
      `neonMaxIdleMinutes (${neonMaxIdleMinutes}) < neonIdleMinutes (${neonIdleMinutes}); clamped to ${neonIdleMinutes}`
    );
    neonMaxIdleMinutes = neonIdleMinutes;
  }

  const carbonMinTokens = asInteger(rawSettings.carbonMinTokens, 150_000, 0);
  const carbonIdleMinutes = asPositiveNumber(rawSettings.carbonIdleMinutes, 30);
  let carbonMaxIdleMinutes = asPositiveNumber(rawSettings.carbonMaxIdleMinutes, 50);
  if (carbonMaxIdleMinutes < carbonIdleMinutes) {
    errors.push(
      `carbonMaxIdleMinutes (${carbonMaxIdleMinutes}) < carbonIdleMinutes (${carbonIdleMinutes}); clamped to ${carbonIdleMinutes}`
    );
    carbonMaxIdleMinutes = carbonIdleMinutes;
  }

  const rawStateDir =
    typeof rawSettings.stateDir === "string" && rawSettings.stateDir.trim().length > 0
      ? expandHome(rawSettings.stateDir.trim(), homeDir)
      : getDefaultPluginStateDir(homeDir);
  const stateDir = path.resolve(rawStateDir);

  const rawCli =
    typeof rawSettings.orcaCliCommand === "string" && rawSettings.orcaCliCommand.trim().length > 0
      ? expandHome(rawSettings.orcaCliCommand.trim(), homeDir)
      : resolveDefaultOrcaCliCommand(homeDir);

  const customParsed = parseCustomRules(rawSettings.customRulesJson);
  if (customParsed.error) {
    errors.push(customParsed.error);
  }

  const builtInCompiled: CompiledRule[] = [
    {
      name: "gemini-4-neon",
      modelPattern: "^gemini-4-neon",
      minContextTokens: neonMinTokens,
      idleMinutes: neonIdleMinutes,
      maxIdleMinutes: neonMaxIdleMinutes,
      regex: /^gemini-4-neon/
    },
    {
      name: "gemini-4-carbon",
      modelPattern: "^gemini-4-carbon",
      minContextTokens: carbonMinTokens,
      idleMinutes: carbonIdleMinutes,
      maxIdleMinutes: carbonMaxIdleMinutes,
      regex: /^gemini-4-carbon/
    }
  ];

  const compiledRules = [...customParsed.rules, ...builtInCompiled];
  const rules: RuleConfig[] = compiledRules.map(({ regex: _regex, ...rule }) => rule);

  const includeSessions = parseSessionIdList(rawSettings.includeSessions);
  const includeWorkspaces = parseWorkspaceList(rawSettings.includeWorkspaces);
  const excludeWorkspaces = parseWorkspaceList(rawSettings.excludeWorkspaces);

  const socketPath = options.socketPathOverride
    ? expandHome(options.socketPathOverride, homeDir)
    : path.join(stateDir, "daemon.sock");
  const statePath = options.statePathOverride
    ? expandHome(options.statePathOverride, homeDir)
    : path.join(stateDir, "state.json");
  const eventsLogPath = options.eventsLogPathOverride
    ? expandHome(options.eventsLogPathOverride, homeDir)
    : path.join(stateDir, "events.jsonl");

  return {
    config: {
      dryRun,
      minUserTurns,
      checkIntervalSeconds,
      stateDir,
      socketPath,
      statePath,
      eventsLogPath,
      orcaCliCommand: rawCli,
      rules,
      compiledRules,
      includeSessions,
      excludeWorkspaces,
      includeWorkspaces,
      configPath: stateDir
    },
    language,
    autoManageHook,
    notifyOnCompact,
    configError: errors.length > 0 ? errors.join("; ") : null
  };
}
