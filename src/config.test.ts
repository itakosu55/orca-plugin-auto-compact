import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, describe, test } from "orca/testing";
import { parseSessionIdList, parseWorkspaceList, resolveConfigFromSettings } from "./config.ts";

const tmpDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oac-plugin-cfg-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("config", () => {
  test("resolves safe defaults with distinct plugin state directory and dryRun=true", () => {
    const homeDir = makeTempHome();
    const resolved = resolveConfigFromSettings({}, { homeDir });

    assert.equal(resolved.configError, null);
    assert.equal(resolved.language, "auto");
    assert.equal(resolved.autoManageHook, false);
    assert.equal(resolved.notifyOnCompact, true);
    assert.equal(resolved.config.dryRun, true);
    assert.equal(resolved.config.minUserTurns, 2);
    assert.equal(
      resolved.config.stateDir,
      path.join(homeDir, ".local", "state", "orca-plugin-auto-compact")
    );
    assert.equal(
      resolved.config.socketPath,
      path.join(homeDir, ".local", "state", "orca-plugin-auto-compact", "daemon.sock")
    );
    assert.equal(resolved.config.orcaCliCommand, "orca");
    assert.deepEqual(resolved.config.includeSessions, []);
    assert.deepEqual(
      resolved.config.rules.map((r) => r.name),
      ["gemini-4-neon", "gemini-4-carbon"]
    );
  });

  test("detects linux shim when present and expands ~/ overrides", () => {
    const homeDir = makeTempHome();
    const shimPath = path.join(homeDir, ".config", "orca", "linux-orca-cli-shim", "orca");
    fs.mkdirSync(path.dirname(shimPath), { recursive: true });
    fs.writeFileSync(shimPath, "#!/bin/sh\n", "utf8");

    const resolved = resolveConfigFromSettings(
      {
        dryRun: false,
        language: "ja",
        stateDir: "~/custom-plugin-state",
        includeSessions: "orca_session_id:sess-a, sess-b\nsess-a\norca_session_id:   ",
        includeWorkspaces: "repo-a, repo-b\nrepo-c",
        excludeWorkspaces: "secret-repo"
      },
      { homeDir }
    );

    assert.equal(resolved.config.orcaCliCommand, shimPath);
    assert.equal(resolved.language, "ja");
    assert.equal(resolved.config.dryRun, false);
    assert.equal(resolved.config.stateDir, path.join(homeDir, "custom-plugin-state"));
    assert.equal(
      resolved.config.socketPath,
      path.join(homeDir, "custom-plugin-state", "daemon.sock")
    );
    assert.deepEqual(resolved.config.includeSessions, ["sess-a", "sess-b"]);
    assert.deepEqual(resolved.config.includeWorkspaces, ["repo-a", "repo-b", "repo-c"]);
    assert.deepEqual(resolved.config.excludeWorkspaces, ["secret-repo"]);
  });

  test("reports configError without crashing when customRulesJson or TTL bounds are invalid", () => {
    const homeDir = makeTempHome();
    const badJson = resolveConfigFromSettings({ customRulesJson: "{not json" }, { homeDir });
    assert.ok(badJson.configError);
    assert.equal(badJson.config.rules.length, 2);

    const badRegex = resolveConfigFromSettings(
      {
        customRulesJson: JSON.stringify([
          {
            name: "broken",
            modelPattern: "[unclosed",
            minContextTokens: 100,
            idleMinutes: 10,
            maxIdleMinutes: 20
          }
        ])
      },
      { homeDir }
    );
    assert.match(badRegex.configError ?? "", /customRulesJson\[0\]\.modelPattern/);

    const clampedTtl = resolveConfigFromSettings(
      { neonIdleMinutes: 30, neonMaxIdleMinutes: 10 },
      { homeDir }
    );
    assert.match(clampedTtl.configError ?? "", /neonMaxIdleMinutes/);
    assert.equal(clampedTtl.config.rules[0]!.maxIdleMinutes, 30);
  });

  test("parseWorkspaceList handles strings and arrays cleanly", () => {
    assert.deepEqual(parseWorkspaceList(" a , b \n c , "), ["a", "b", "c"]);
    assert.deepEqual(parseWorkspaceList([" x ", "", "y"]), ["x", "y"]);
    assert.deepEqual(parseWorkspaceList(null), []);
  });

  test("parseSessionIdList normalizes orca_session_id prefix and deduplicates", () => {
    assert.deepEqual(
      parseSessionIdList(" orca_session_id:abc , def \n abc \n orca_session_id: \n"),
      ["abc", "def"]
    );
    assert.deepEqual(parseSessionIdList(["orca_session_id:s1", "s1", "s2"]), ["s1", "s2"]);
    assert.deepEqual(parseSessionIdList(null), []);
  });
});
