import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { getUiCopy, SUPPORTED_UI_LOCALES } from "../../src/ui/copy.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const WEB_PLANNER_COPY_KEYS = [
  "secWebPlanner",
  "wpMcpLabel",
  "wpMcpHint",
  "wpMcpStatusOn",
  "wpMcpStatusStandby",
  "wpMcpStatusOff",
  "wpEndpointLabel",
  "wpEndpointHint",
  "wpCopyEndpointBtn",
  "wpCopiedEndpointBtn",
  "wpPairLabel",
  "wpPairHint",
  "wpIssueBtn",
  "wpReissueBtn",
  "wpIssuingBtn",
  "wpCodeLabel",
  "wpRemaining",
  "wpCodeExpired",
  "wpIssueFailedToast",
];

test("web planner settings copy exists in all 9 locales", () => {
  assert.equal(SUPPORTED_UI_LOCALES.length, 9);
  for (const locale of SUPPORTED_UI_LOCALES) {
    const settings = getUiCopy(locale).desktop.settings;
    for (const key of WEB_PLANNER_COPY_KEYS) {
      assert.equal(typeof settings[key], "string", `${locale}.${key}`);
      assert.ok(settings[key].trim().length > 0, `${locale}.${key}`);
    }
    assert.ok(settings.wpRemaining.includes("{time}"), `${locale}.wpRemaining`);
    assert.ok(settings.wpMcpStatusOn.includes("{connections}"), `${locale}.wpMcpStatusOn`);
    assert.ok(settings.wpMcpStatusOn.includes("{tools}"), `${locale}.wpMcpStatusOn`);
    assert.ok(settings.wpMcpStatusOn.includes("{total}"), `${locale}.wpMcpStatusOn`);
    assert.ok(settings.wpMcpStatusStandby.includes("{tools}"), `${locale}.wpMcpStatusStandby`);
    assert.ok(settings.wpMcpStatusStandby.includes("{total}"), `${locale}.wpMcpStatusStandby`);
    assert.equal(settings.wpFileLabel, undefined, `${locale} should not keep removed wpFile* copy`);
  }
});

test("web planner settings panel shows streamlined MCP status, copyable bridge URL, and 6-digit pairing", async () => {
  const appSrc = await readFile(path.join(ROOT, "desktop", "renderer-src", "App.jsx"), "utf8");
  assert.match(appSrc, /data-settings-sec="web-planner"/);
  assert.match(appSrc, /data-web-planner-mcp-state="true"/);
  assert.match(appSrc, /data-web-planner-endpoint="true"/);
  assert.match(appSrc, /data-web-planner-endpoint-copy="true"/);
  assert.match(appSrc, /data-web-planner-code="true"/);
  assert.match(appSrc, /data-web-planner-pair-issue="true"/);
  assert.match(appSrc, /\/api\/web-planner\/pair\/issue/);
  assert.match(appSrc, /\/api\/web-planner\/mcp\/status/);
  assert.match(appSrc, /dCopy\.settings\.wpRemaining\.replace\(/);
  assert.match(appSrc, /dCopy\.settings\.wpMcpStatusOn/);
  assert.match(appSrc, /dCopy\.settings\.wpMcpStatusStandby/);
  assert.match(appSrc, /dCopy\.settings\.wpMcpStatusOff/);

  // Removed file-bridge controls must not linger in desktop UI
  assert.doesNotMatch(appSrc, /data-web-planner-file-/);
  assert.doesNotMatch(appSrc, /\/api\/web-planner\/file-runs/);

  const fnMatch = appSrc.match(/function formatWebPlannerCountdown\(ms\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "formatWebPlannerCountdown helper must exist");
  const format = new Function(`${fnMatch[0]}; return formatWebPlannerCountdown;`)();
  assert.equal(format(0), "00:00");
  assert.equal(format(999), "00:01");
  assert.equal(format(299000), "04:59");
  assert.equal(format(300000), "05:00");
  assert.equal(format(-5), "00:00");

  const runtimeSrc = await readFile(path.join(ROOT, "desktop", "runtime-manager.cjs"), "utf8");
  assert.match(runtimeSrc, /"\/api\/web-planner\/pair\/issue"/);
  assert.match(runtimeSrc, /"\/api\/web-planner\/status"/);
  assert.match(runtimeSrc, /"\/api\/web-planner\/mcp\/status"/);
  assert.doesNotMatch(runtimeSrc, /\/api\/web-planner\/file-runs/);
});
