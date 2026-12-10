import os from "node:os";
import path from "node:path";
import { defineCheck } from "orca/testing";

const checkBaseDir = path.join(os.tmpdir(), "orca-plugin-auto-compact-check");

export default defineCheck({
  dryRunDefault: {
    settings: {
      dryRun: true,
      language: "en",
      autoManageHook: false,
      stateDir: path.join(checkBaseDir, "dry-run")
    }
  },
  liveWithHistory: {
    settings: {
      dryRun: false,
      language: "en",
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
  },
  japaneseDryRun: {
    settings: {
      dryRun: true,
      language: "ja",
      autoManageHook: false,
      stateDir: path.join(checkBaseDir, "ja-dry-run")
    }
  },
  japaneseLiveWithHistory: {
    settings: {
      dryRun: false,
      language: "ja",
      autoManageHook: false,
      stateDir: path.join(checkBaseDir, "ja-live")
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
