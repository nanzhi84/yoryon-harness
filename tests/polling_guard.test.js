import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "bin", "harness.js");

const POLLING_REASON_PATTERN = /while|until|sleep|轮询|死循环|polling|schedule/i;

function runCli(cwd, args, options = {}) {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 15000,
    ...options,
  });
  assert.equal(res.error, undefined, res.error ? String(res.error) : "");
  return res;
}

function runPreTool(commandLine, isDaemon = false, cwd = REPO_ROOT) {
  const res = runCli(cwd, ["hook", "pre-tool"], {
    input: JSON.stringify({
      toolCall: {
        name: "run_command",
        args: {
          CommandLine: commandLine,
          IsDaemon: isDaemon,
        },
      },
    }),
  });
  return {
    status: res.status,
    stdout: res.stdout.trim(),
    stderr: res.stderr.trim(),
    json: res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null,
  };
}

describe("TestPollingLoopGuard", () => {
  it("test_shell_polling_loops_with_sleep_are_denied_even_when_wrapped", () => {
    const forbiddenCommands = [
      "harness watch --timeout 30s -- sh -c 'while true; do sleep 5; done'",
      "harness watch --timeout 30s -- sh -c 'until test -f x; do sleep 1; done'",
      "harness watch --timeout 30s -- sh -c 'for i in 1 2 3; do sleep 2; done'",
      "harness watch --timeout 30s -- sh -c 'while test -f lock; do sleep 1; done'",
    ];

    for (const cmd of forbiddenCommands) {
      const res = runPreTool(cmd);
      assert.equal(res.status, 0, `Expected exit 0 JSON response for pre-tool on: ${cmd}`);
      assert.equal(
        res.json?.decision,
        "deny",
        `Expected pre-tool to deny polling loop command: ${cmd}, got: ${JSON.stringify(res.json)}`
      );
      assert.match(
        res.json?.reason || "",
        POLLING_REASON_PATTERN,
        `Expected polling/sleep denial reason for ${cmd}, got: ${res.json?.reason}`
      );
    }
  });

  it("test_script_sleep_polling_loops_are_denied_even_when_wrapped", () => {
    const forbiddenCommands = [
      'harness watch --timeout 30s -- python3 -c "import time; while True: time.sleep(1)"',
      'harness watch --timeout 30s -- python3 -c "import time, os; while not os.path.exists(\'done\'): time.sleep(1)"',
    ];

    for (const cmd of forbiddenCommands) {
      const res = runPreTool(cmd);
      assert.equal(res.status, 0, `Expected exit 0 JSON response for pre-tool on: ${cmd}`);
      assert.equal(
        res.json?.decision,
        "deny",
        `Expected pre-tool to deny script sleep loop: ${cmd}, got: ${JSON.stringify(res.json)}`
      );
      assert.match(
        res.json?.reason || "",
        POLLING_REASON_PATTERN,
        `Expected polling/sleep denial reason for ${cmd}, got: ${res.json?.reason}`
      );
    }
  });

  it("test_standalone_top_level_sleep_commands_are_denied_as_polling", () => {
    const forbiddenCommands = ["sleep 10", "sleep 10; echo done"];

    for (const cmd of forbiddenCommands) {
      const res = runPreTool(cmd);
      assert.equal(res.status, 0, `Expected exit 0 JSON response for pre-tool on: ${cmd}`);
      assert.equal(
        res.json?.decision,
        "deny",
        `Expected pre-tool to deny standalone top-level sleep command: ${cmd}`
      );
      assert.match(
        res.json?.reason || "",
        POLLING_REASON_PATTERN,
        `Expected standalone sleep command '${cmd}' to be denied with a polling/sleep reason (not merely missing watchdog wrapper), got: ${res.json?.reason}`
      );
    }
  });

  it("test_compound_startup_delay_and_normal_watched_commands_are_allowed", () => {
    const allowedCommands = [
      "harness watch --timeout 30s -- sh -c 'node server.js & sleep 1 && curl http://localhost:3000'",
      "harness watch --timeout 30s -- node server.js & sleep 1 && curl http://localhost:3000",
      "harness watch --timeout 30s -- node --test",
      "harness watch --timeout 30s -- sleep 1",
    ];

    for (const cmd of allowedCommands) {
      const res = runPreTool(cmd);
      assert.equal(res.status, 0, `Expected exit 0 JSON response for pre-tool on: ${cmd}`);
      assert.equal(
        res.json?.decision,
        "allow",
        `Expected pre-tool to ALLOW legitimate command: ${cmd}, got: ${JSON.stringify(res.json)}`
      );
    }
  });
});

describe("TestHookGuardBannerAccuracy", () => {
  it("test_linter_failure_in_hook_run_omits_misleading_guard_banner", () => {
    fs.mkdirSync(path.join(REPO_ROOT, "work"), { recursive: true });
    const sandbox = fs.mkdtempSync(path.join(REPO_ROOT, "work", "hook-banner-"));
    try {
      const initRes = runCli(sandbox, ["init"]);
      assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);

      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify({ rootAllowlist: ["node_modules", "eslint.config.js"] }, null, 2),
        "utf8"
      );
      fs.writeFileSync(path.join(sandbox, "eslint.config.js"), "export default [];\n", "utf8");
      fs.mkdirSync(path.join(sandbox, "src"), { recursive: true });
      fs.writeFileSync(path.join(sandbox, "src", "index.js"), "const unused = 1;\n", "utf8");

      const nodeBinDir = path.join(sandbox, "node_modules", ".bin");
      fs.mkdirSync(nodeBinDir, { recursive: true });
      const eslintBin = path.join(nodeBinDir, "eslint");
      const payload = JSON.stringify([
        {
          filePath: "src/index.js",
          errorCount: 1,
          warningCount: 0,
          messages: [
            {
              ruleId: "no-unused-vars",
              severity: 2,
              message: "unused variable",
              line: 1,
              column: 7,
            },
          ],
        },
      ]).replace(/'/g, "'\\''");
      fs.writeFileSync(eslintBin, `#!/bin/sh\nprintf '%s\\n' '${payload}'\nexit 1\n`, {
        mode: 0o755,
      });
      fs.chmodSync(eslintBin, 0o755);

      const hookRes = runCli(sandbox, ["hook", "run"]);
      assert.equal(hookRes.status, 1, "Expected hook run to block on linter failure");
      assert.ok(
        hookRes.stderr.includes("[eslint]"),
        `Expected linter failure diagnostic in stderr, got: ${hookRes.stderr}`
      );
      assert.equal(
        hookRes.stderr.includes("[pyright-strict-guard]") ||
          hookRes.stdout.includes("[pyright-strict-guard]"),
        false,
        `Hook run failure must NOT emit misleading [pyright-strict-guard] banner; stderr: ${hookRes.stderr}`
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("test_pre_tool_and_agent_stop_blocks_omit_misleading_guard_banner", () => {
    const preToolRes = runPreTool("pytest tests/");
    assert.equal(preToolRes.status, 0);
    assert.equal(preToolRes.json?.decision, "deny");
    assert.equal(
      preToolRes.stdout.includes("[pyright-strict-guard]") ||
        preToolRes.stderr.includes("[pyright-strict-guard]"),
      false,
      `Pre-tool deny output must NOT emit [pyright-strict-guard]: ${preToolRes.stdout} ${preToolRes.stderr}`
    );

    fs.mkdirSync(path.join(REPO_ROOT, "work"), { recursive: true });
    const sandbox = fs.mkdtempSync(path.join(REPO_ROOT, "work", "hook-stop-banner-"));
    try {
      const initRes = runCli(sandbox, ["init"]);
      assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);
      fs.mkdirSync(path.join(sandbox, "tests"), { recursive: true });
      fs.writeFileSync(path.join(sandbox, "tests", "test_phase99.py"), "# bad name\n", "utf8");

      const stopRes = runCli(sandbox, ["hook", "run", "--agent"], {
        input: JSON.stringify({ terminationReason: "NO_TOOL_CALL" }),
      });
      assert.equal(stopRes.status, 2, "Expected agent stop hook to block on doctor violation");
      assert.equal(
        stopRes.stdout.includes("[pyright-strict-guard]") ||
          stopRes.stderr.includes("[pyright-strict-guard]"),
        false,
        `Agent stop hook output must NOT emit [pyright-strict-guard]: ${stopRes.stdout} ${stopRes.stderr}`
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
