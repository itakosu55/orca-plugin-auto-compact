import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, assert, describe, test } from "orca/testing";
import {
  HOOK_TOP_LEVEL_KEY,
  getDefaultHookScriptPath,
  inspectHookStatus,
  installHook,
  uninstallHook
} from "./hooks-installer.ts";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oac-plugin-hooks-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("hooks-installer", () => {
  test("resolves scripts/hook.mjs relative to module URL", () => {
    const scriptPath = getDefaultHookScriptPath();
    assert.ok(scriptPath.endsWith(path.join("scripts", "hook.mjs")));
    assert.equal(fs.existsSync(scriptPath), true);
  });

  test("installs auto-compact with --socket while preserving existing hooks and writing backup", () => {
    const dir = makeTempDir();
    const hooksPath = path.join(dir, "hooks.json");
    const backupDir = path.join(dir, "backups");
    const socketPath = path.join(dir, "team;west", "daemon.sock");
    const hookScriptPath = path.join(dir, "plugin root", "scripts", "hook.mjs");
    const existing = {
      "orca-status": {
        PreInvocation: [{ type: "command", command: "/bin/sh -c 'echo {}'", timeout: 10 }],
        Stop: [{ type: "command", command: "/bin/sh -c 'echo {\"decision\":\"\"}'", timeout: 10 }]
      }
    };
    fs.writeFileSync(hooksPath, `${JSON.stringify(existing, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    fs.chmodSync(hooksPath, 0o600);

    const beforeStatus = inspectHookStatus({
      hooksPath,
      nodeBinary: "/usr/bin/node",
      hookScriptPath,
      socketPath
    });
    assert.equal(beforeStatus.status, "not_installed");

    const res = installHook({
      hooksPath,
      backupDir,
      nodeBinary: "/usr/bin/node",
      hookScriptPath,
      socketPath
    });

    assert.ok(res.backupPath);
    assert.equal(fs.existsSync(res.backupPath), true);
    assert.equal(
      fs.readFileSync(res.backupPath, "utf8"),
      `${JSON.stringify(existing, null, 2)}\n`
    );

    const updated = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(updated["orca-status"], existing["orca-status"]);
    assert.equal(fs.statSync(hooksPath).mode & 0o777, 0o600);
    const expectedCmd = `/usr/bin/node '${hookScriptPath}' --socket '${socketPath}'`;
    assert.deepEqual(updated[HOOK_TOP_LEVEL_KEY], {
      PreInvocation: [{ type: "command", command: expectedCmd, timeout: 5 }],
      Stop: [{ type: "command", command: expectedCmd, timeout: 5 }]
    });

    const installedStatus = inspectHookStatus({
      hooksPath,
      nodeBinary: "/usr/bin/node",
      hookScriptPath,
      socketPath
    });
    assert.equal(installedStatus.status, "installed");

    // Verify 3-word --socket=path form is also recognized as installed
    const equalsCmd = `/usr/bin/node '${hookScriptPath}' --socket='${socketPath}'`;
    updated[HOOK_TOP_LEVEL_KEY] = {
      PreInvocation: [{ type: "command", command: equalsCmd, timeout: 5 }],
      Stop: [{ type: "command", command: equalsCmd, timeout: 5 }]
    };
    fs.writeFileSync(hooksPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
    const equalsStatus = inspectHookStatus({
      hooksPath,
      nodeBinary: "/usr/bin/node",
      hookScriptPath,
      socketPath
    });
    assert.equal(equalsStatus.status, "installed");

    // Verify rapid second install produces a distinct backup without overwriting the first
    const secondRes = installHook({
      hooksPath,
      backupDir,
      nodeBinary: "/usr/bin/node",
      hookScriptPath,
      socketPath
    });
    assert.ok(secondRes.backupPath);
    assert.notEqual(secondRes.backupPath, res.backupPath);
    assert.equal(fs.existsSync(res.backupPath), true);
    assert.equal(fs.existsSync(secondRes.backupPath), true);

    const differentSocketStatus = inspectHookStatus({
      hooksPath,
      nodeBinary: "/usr/bin/node",
      hookScriptPath,
      socketPath: path.join(dir, "other.sock")
    });
    assert.equal(differentSocketStatus.status, "pointing_elsewhere");
  });

  test("uninstallHook removes only auto-compact and preserves orca-status", () => {
    const dir = makeTempDir();
    const hooksPath = path.join(dir, "hooks.json");
    const backupDir = path.join(dir, "backups");
    const initial = {
      "orca-status": { Stop: [{ type: "command", command: "keep", timeout: 10 }] }
    };
    fs.writeFileSync(hooksPath, JSON.stringify(initial, null, 2), "utf8");

    installHook({
      hooksPath,
      backupDir,
      nodeBinary: "/usr/bin/node",
      hookScriptPath: "/opt/plugin/scripts/hook.mjs",
      socketPath: path.join(dir, "daemon.sock")
    });

    const un = uninstallHook({ hooksPath, backupDir });
    assert.equal(un.removed, true);
    assert.ok(un.backupPath);

    const after = JSON.parse(fs.readFileSync(hooksPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(after["orca-status"], initial["orca-status"]);
    assert.equal(after[HOOK_TOP_LEVEL_KEY], undefined);
  });
});
