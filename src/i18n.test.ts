import { assert, describe, test } from "orca/testing";
import {
  formatDecisionLabel,
  formatDurationSeconds,
  formatHookBadgeLabel,
  formatReasonLabel,
  getMessages,
  localizeHookReason,
  normalizeLanguageSetting,
  normalizeLocaleTag,
  resolveLocale,
  resolveLocaleFromEnv
} from "./i18n.ts";

describe("i18n", () => {
  test("normalizes language setting values safely", () => {
    assert.equal(normalizeLanguageSetting("auto"), "auto");
    assert.equal(normalizeLanguageSetting("en"), "en");
    assert.equal(normalizeLanguageSetting("ja"), "ja");
    assert.equal(normalizeLanguageSetting(" JA "), "ja");
    assert.equal(normalizeLanguageSetting("fr"), "auto");
    assert.equal(normalizeLanguageSetting(undefined), "auto");
    assert.equal(normalizeLanguageSetting(123), "auto");
  });

  test("normalizes BCP-47 and POSIX locale tags", () => {
    assert.equal(normalizeLocaleTag("ja"), "ja");
    assert.equal(normalizeLocaleTag("ja-JP"), "ja");
    assert.equal(normalizeLocaleTag("JA_JP.UTF-8"), "ja");
    assert.equal(normalizeLocaleTag("ja.UTF-8"), "ja");
    assert.equal(normalizeLocaleTag("en"), "en");
    assert.equal(normalizeLocaleTag("en-US"), "en");
    assert.equal(normalizeLocaleTag("en_US.UTF-8"), "en");
    assert.equal(normalizeLocaleTag("fr-FR"), "en");
    assert.equal(normalizeLocaleTag("japanese"), "en");
    assert.equal(normalizeLocaleTag("  "), null);
    assert.equal(normalizeLocaleTag(null), null);
  });

  test("resolves locale from env vars with POSIX precedence (LC_ALL > LC_MESSAGES > LANG)", () => {
    assert.equal(
      resolveLocaleFromEnv({ LC_ALL: "", LC_MESSAGES: "", LANG: "ja_JP.UTF-8" }),
      "ja"
    );
    assert.equal(
      resolveLocaleFromEnv({ LC_ALL: "en_US.UTF-8", LANG: "ja_JP.UTF-8" }),
      "en"
    );
    assert.equal(
      resolveLocaleFromEnv({ LC_ALL: "C", LC_MESSAGES: "ja_JP.UTF-8", LANG: "ja_JP.UTF-8" }),
      "en"
    );
    assert.equal(
      resolveLocaleFromEnv({ LC_MESSAGES: "ja_JP.UTF-8", LANG: "en_US.UTF-8" }),
      "ja"
    );
    assert.equal(resolveLocaleFromEnv({}), "en");
  });

  test("resolveLocale honors explicit en/ja override, auto uiLocale, and env fallback", () => {
    assert.equal(
      resolveLocale("en", { uiLocale: "ja-JP", env: { LANG: "ja_JP.UTF-8" } }),
      "en"
    );
    assert.equal(
      resolveLocale("ja", { uiLocale: "en-US", env: { LANG: "en_US.UTF-8" } }),
      "ja"
    );
    assert.equal(
      resolveLocale("auto", { uiLocale: "ja-JP", env: { LANG: "en_US.UTF-8" } }),
      "ja"
    );
    assert.equal(
      resolveLocale("auto", { uiLocale: "en-US", env: { LANG: "ja_JP.UTF-8" } }),
      "en"
    );
    assert.equal(
      resolveLocale("auto", { uiLocale: null, env: { LANG: "ja_JP.UTF-8" } }),
      "ja"
    );
    assert.equal(resolveLocale("auto", {}), "en");
  });

  test("provides complete English and Japanese dictionaries, hook reasons, decisions, and durations", () => {
    const en = getMessages("en");
    const ja = getMessages("ja");

    assert.deepEqual(Object.keys(ja).sort(), Object.keys(en).sort());
    assert.deepEqual(Object.keys(ja.decisions).sort(), Object.keys(en.decisions).sort());
    assert.deepEqual(Object.keys(ja.reasons).sort(), Object.keys(en.reasons).sort());

    assert.equal(formatHookBadgeLabel("en", "installed"), "Installed");
    assert.equal(formatHookBadgeLabel("ja", "installed"), "インストール済み");

    assert.equal(formatDecisionLabel("ja", "dry_run_would_compact"), "ドライラン一致");
    assert.equal(formatReasonLabel("ja", "below_token_threshold"), "トークンしきい値未満");
    assert.equal(formatDecisionLabel("ja", "unknown_decision"), "unknown_decision");

    assert.equal(formatDurationSeconds("en", 0), "due");
    assert.equal(formatDurationSeconds("ja", 0), "まもなく");
    assert.equal(formatDurationSeconds("en", 65), "1m 5s");
    assert.equal(formatDurationSeconds("ja", 65), "1分5秒");

    const localizedNotFound = localizeHookReason("ja", {
      status: "not_installed",
      hooksPath: "/tmp/hooks.json",
      currentCommand: null,
      expectedCommand: "node hook.mjs",
      reason: 'No "auto-compact" entry in /tmp/hooks.json'
    });
    assert.match(localizedNotFound, /エントリがありません/);
  });
});
