import os from "node:os";
import path from "node:path";
import { defineCheck } from "orca/testing";

const checkBaseDir = path.join(os.tmpdir(), "orca-plugin-auto-compact-check");

export default defineCheck({
  dryRunDefault: {
    settings: {
      dryRun: true,
      autoManageHook: false,
      stateDir: path.join(checkBaseDir, "dry-run")
    }
  },
  liveWithHistory: {
    settings: {
      dryRun: false,
      autoManageHook: false,
      stateDir: path.join(checkBaseDir, "live")
    },
    storage: {
      lifetimeStats: {
        compactedCount: 3,
        dryRunCount: 7,
        lastCompactedAtMs: Date.now() - 120_000,
        lastCompactedModel: "gemini-4-neon-high",
        lastCompactedTokens: 195_000
      }
    }
  }
});
