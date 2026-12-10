import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Expands a leading `~/` or `~` to the provided or current user's home directory.
 */
export function expandHome(filePath: string, homeDir: string = os.homedir()): string {
  if (filePath === "~") {
    return homeDir;
  }
  if (filePath.startsWith("~/")) {
    return path.join(homeDir, filePath.slice(2));
  }
  return filePath;
}

/**
 * Ensures the parent directory of `filePath` exists.
 */
export function ensureParentDir(filePath: string, dirMode = 0o700): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: dirMode });
}

/**
 * Atomically writes `content` to `filePath` using a temporary sibling file and rename.
 */
export function atomicWriteFile(filePath: string, content: string, fileMode = 0o600): void {
  ensureParentDir(filePath);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: fileMode });
    fs.chmodSync(tmpPath, fileMode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors after write failure.
    }
    throw err;
  }
}
