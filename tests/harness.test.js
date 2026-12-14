import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "node:test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_BIN = path.join(REPO_ROOT, "bin/harness.js");

function runCli(cwd, args, options = {}) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 15000,
    ...options,
  });
}

describe("TestUniversalHarness", () => {
  it("test_cli_lifecycle_and_guardrails_pass_blackbox_contracts", () => {
    const sandboxRoot = path.join(REPO_ROOT, "work", "blackbox-test-repo");
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
    fs.mkdirSync(sandboxRoot, { recursive: true });

    try {
      // 1. Empty directory fails GIT001 (and no longer emits removed HAR001/ARC001)
  const failEmpty = runCli(sandboxRoot, ["doctor", "--json"]);
  assert.equal(failEmpty.status, 1);
  const emptyReport = JSON.parse(failEmpty.stdout);
  assert.equal(emptyReport.ok, false);
  assert.ok(emptyReport.diagnostics.some((d) => d.code === "GIT001"));
  assert.equal(
    emptyReport.diagnostics.some((d) => d.code === "HAR001" || d.code === "ARC001"),
    false,
    `HAR001/ARC001 must no longer be emitted, got: ${JSON.stringify(emptyReport.diagnostics)}`
  );

  // 2. harness init sets up full structure and passes doctor
  const initRes = runCli(sandboxRoot, ["init"]);
  assert.equal(initRes.status, 0);

  const passInit = runCli(sandboxRoot, ["doctor"]);
  assert.equal(passInit.status, 0, passInit.stderr);

  // 3. harness adr new + harness adr supersede
  assert.equal(runCli(sandboxRoot, ["adr", "new", "use-postgres"]).status, 0);
  const adr0001Path = path.join(sandboxRoot, "docs", "adr", "0001-use-postgres.md");
  fs.writeFileSync(
    adr0001Path,
    fs
      .readFileSync(adr0001Path, "utf8")
      .replace(/<!--[\s\S]*?-->/g, "Documented architectural context, decision, and impact."),
    "utf8"
  );
  assert.equal(
    runCli(sandboxRoot, [
      "adr",
      "supersede",
      "0001",
      "migrate-to-supabase",
      "--reason",
      "Need RLS and Realtime",
    ]).status,
    0
  );
  const adr0002Path = path.join(sandboxRoot, "docs", "adr", "0002-migrate-to-supabase.md");
  fs.writeFileSync(
    adr0002Path,
    fs
      .readFileSync(adr0002Path, "utf8")
      .replace(/<!--[\s\S]*?-->/g, "Documented migration context, decision, and consequences."),
    "utf8"
  );
  assert.equal(runCli(sandboxRoot, ["doctor"]).status, 0);

  // 4. Unindexed file in docs/reference/ triggers REF001
  fs.mkdirSync(path.join(sandboxRoot, ".agents"), { recursive: true });
  fs.writeFileSync(
    path.join(sandboxRoot, ".agents", "harness.json"),
    JSON.stringify({ docs: { allowlist: { reference: ["vendor-api.pdf"] } } }, null, 2),
    "utf8"
  );
  fs.writeFileSync(path.join(sandboxRoot, "docs/reference/vendor-api.pdf"), "dummy", "utf8");
  const refFail = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(refFail.diagnostics.some((d) => d.code === "REF001"));

  // Registering it in 3-column docs/reference/INDEX.md resolves REF001
  fs.appendFileSync(
    path.join(sandboxRoot, "docs/reference/INDEX.md"),
    "| `vendor-api.pdf` | 第三方接口规范 | 已封存 |\n",
    "utf8"
  );
  assert.equal(runCli(sandboxRoot, ["doctor"]).status, 0);

  // 5. Dead link (LNK001), broken anchor (LNK002), conversation remnant (VOX001), and invalid suppression (SUP001)
  const originalReadmeMd = fs.readFileSync(path.join(sandboxRoot, "README.md"), "utf8");
  fs.appendFileSync(
    path.join(sandboxRoot, "README.md"),
    "\n根据你的要求，See [missing file](docs/non-existent.md) and [missing anchor](docs/reference/INDEX.md#no-such-heading).\n<!-- harness-ignore VOX001 -->\n",
    "utf8"
  );
  const linkFail = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(linkFail.diagnostics.some((d) => d.code === "LNK001"));
  assert.ok(linkFail.diagnostics.some((d) => d.code === "LNK002"));
  assert.ok(linkFail.diagnostics.some((d) => d.code === "VOX001"));
  assert.ok(linkFail.diagnostics.some((d) => d.code === "SUP001"));

  // 6. Hook install (.agents/hooks.json) & agent hook verification + sandbox TTL cleanup
  assert.equal(runCli(sandboxRoot, ["hook", "install", "--agents"]).status, 0);
  assert.ok(fs.existsSync(path.join(sandboxRoot, ".agents/hooks.json")));

  const expiredWork = path.join(sandboxRoot, "work", "expired-run");
  const freshWork = path.join(sandboxRoot, "work", "fresh-run");
  const expiredTeamwork = path.join(sandboxRoot, ".agents", "teamwork", "expired-subagent");
  const nestedAgents = path.join(sandboxRoot, ".agents", ".agents", "hooks");
  fs.mkdirSync(expiredWork, { recursive: true });
  fs.mkdirSync(freshWork, { recursive: true });
  fs.mkdirSync(expiredTeamwork, { recursive: true });
  fs.mkdirSync(nestedAgents, { recursive: true });
  const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000);
  fs.utimesSync(expiredWork, twoDaysAgo, twoDaysAgo);
  fs.utimesSync(expiredTeamwork, twoDaysAgo, twoDaysAgo);

  const hookAgentRes = runCli(sandboxRoot, ["hook", "run", "--agent"]);
  assert.equal(hookAgentRes.status, 2);
  assert.equal(fs.existsSync(expiredWork), false, "Expired work dir should be auto-cleaned by hook");
  assert.equal(fs.existsSync(expiredTeamwork), false, "Expired .agents/teamwork dir should be auto-cleaned by hook");
  assert.equal(fs.existsSync(path.join(sandboxRoot, ".agents", ".agents")), false, "Nested .agents/.agents should be auto-cleaned by hook");
  assert.equal(fs.existsSync(path.join(sandboxRoot, ".agents", "hooks.json")), true, ".agents/hooks.json must be preserved");
  assert.equal(fs.existsSync(freshWork), true, "Fresh work dir should be preserved by hook");

  assert.equal(runCli(sandboxRoot, ["clean", "--all"]).status, 0);
  assert.equal(fs.existsSync(freshWork), false, "harness clean --all should remove all sandbox items");

  // Restore README.md so sandbox repo passes doctor cleanly before testing TST001/TST002 & typecheck hooks
  fs.writeFileSync(path.join(sandboxRoot, "README.md"), originalReadmeMd, "utf8");
  assert.equal(runCli(sandboxRoot, ["doctor"]).status, 0);

  // 7. Test Contract Static Checks (TST001 & TST002 in harness doctor and harness rule)
  const ruleTst001 = runCli(sandboxRoot, ["rule", "TST001"]);
  assert.equal(ruleTst001.status, 0);
  assert.ok(ruleTst001.stdout.includes("TST001"));

  const ruleTst002 = runCli(sandboxRoot, ["rule", "TST002"]);
  assert.equal(ruleTst002.status, 0);
  assert.ok(ruleTst002.stdout.includes("TST002"));

  const ruleAll = runCli(sandboxRoot, ["rule", "--all"]);
  assert.equal(ruleAll.status, 0);
  assert.ok(ruleAll.stdout.includes("TST001"));
  assert.ok(ruleAll.stdout.includes("TST002"));

  // 7a. TST001: Phase/number-named test files trigger TST001
  const testsDir = path.join(sandboxRoot, "tests");
  fs.mkdirSync(testsDir, { recursive: true });

  for (const badFileName of ["test_phase1.py", "test1.py", "phase1.test.js"]) {
    const badFilePath = path.join(testsDir, badFileName);
    fs.writeFileSync(badFilePath, "# dummy test\n", "utf8");
    const badNameReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
    assert.ok(
      badNameReport.diagnostics.some((d) => d.code === "TST001"),
      `Expected ${badFileName} to trigger TST001`
    );
    fs.rmSync(badFilePath, { force: true });
  }

  // 7b. TST001: Top-level def test_... (not inside class Test<Subject>:) triggers TST001
  const billingTestPath = path.join(testsDir, "test_billing.py");
  fs.writeFileSync(
    billingTestPath,
    "def test_invoice_created():\n    assert True\n",
    "utf8"
  );
  const topLevelReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(
    topLevelReport.diagnostics.some((d) => d.code === "TST001"),
    "Top-level def test_invoice_created() should trigger TST001"
  );

  // 7c. TST001: Single-word method name def test_invoice(self): inside class TestBilling: triggers TST001
  fs.writeFileSync(
    billingTestPath,
    "class TestBilling:\n    def test_invoice(self):\n        assert True\n",
    "utf8"
  );
  const singleWordReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(
    singleWordReport.diagnostics.some((d) => d.code === "TST001"),
    "Single-word def test_invoice(self) should trigger TST001"
  );

  // 7d. TST001: Valid class TestBilling: with def test_valid_order_generates_invoice(self): passes TST001
  fs.writeFileSync(
    billingTestPath,
    "class TestBilling:\n    def test_valid_order_generates_invoice(self):\n        assert True\n",
    "utf8"
  );
  const validTst001Report = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.equal(
    validTst001Report.diagnostics.some((d) => d.code === "TST001"),
    false,
    "Valid class TestBilling + two-part test method should pass TST001"
  );

  // 7e. TST002: Forbidden mocking / monkeypatching in Python and JS test files triggers TST002
  fs.writeFileSync(
    billingTestPath,
    "from unittest.mock import MagicMock, patch\n\nclass TestBilling:\n    def test_valid_order_generates_invoice(self):\n        assert True\n",
    "utf8"
  );
  const mockImportReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(
    mockImportReport.diagnostics.some((d) => d.code === "TST002"),
    "unittest.mock import should trigger TST002"
  );

  fs.writeFileSync(
    billingTestPath,
    'class TestBilling:\n    def test_valid_order_generates_invoice(self, monkeypatch):\n        monkeypatch.setattr(target, "fn", fake)\n        assert True\n',
    "utf8"
  );
  const setattrReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(
    setattrReport.diagnostics.some((d) => d.code === "TST002"),
    "monkeypatch.setattr should trigger TST002"
  );

  const jsTestPath = path.join(testsDir, "billing.test.js");
  fs.writeFileSync(jsTestPath, 'jest.mock("axios");\n', "utf8");
  const jestMockReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(
    jestMockReport.diagnostics.some((d) => d.code === "TST002"),
    'jest.mock("axios") in JS test file should trigger TST002'
  );
  fs.rmSync(jsTestPath, { force: true });

  // 7f. TST002: monkeypatch.setenv and monkeypatch.delenv are allowed and do NOT trigger TST002
  fs.writeFileSync(
    billingTestPath,
    'class TestBilling:\n    def test_valid_order_generates_invoice(self, monkeypatch):\n        monkeypatch.setenv("WLH_ALLOW_LOOPBACK", "0")\n        monkeypatch.delenv("SECRET_KEY", raising=False)\n        assert True\n',
    "utf8"
  );
  const envPatchReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.equal(
    envPatchReport.diagnostics.some((d) => d.code === "TST002"),
    false,
    "monkeypatch.setenv and monkeypatch.delenv should NOT trigger TST002"
  );

  // 7g. TST002 + SUP001: Unreasoned # harness-ignore TST002 triggers SUP001; reasoned comment suppresses TST002 cleanly
  fs.writeFileSync(
    billingTestPath,
    "# harness-ignore TST002\nfrom unittest.mock import MagicMock, patch\n\nclass TestBilling:\n    def test_valid_order_generates_invoice(self):\n        assert True\n",
    "utf8"
  );
  const unreasonedSupReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(
    unreasonedSupReport.diagnostics.some((d) => d.code === "SUP001"),
    "Unreasoned # harness-ignore TST002 should trigger SUP001"
  );

  fs.writeFileSync(
    billingTestPath,
    "# harness-ignore TST002: simulate kernel disk-full IOError\nfrom unittest.mock import MagicMock, patch\n\nclass TestBilling:\n    def test_valid_order_generates_invoice(self):\n        assert True\n",
    "utf8"
  );
  const reasonedSupReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.equal(
    reasonedSupReport.diagnostics.some((d) => d.code === "TST002"),
    false,
    "Reasoned # harness-ignore TST002 should suppress TST002"
  );
  assert.equal(
    reasonedSupReport.diagnostics.some((d) => d.code === "SUP001"),
    false,
    "Reasoned # harness-ignore TST002 should not trigger SUP001"
  );
  assert.equal(reasonedSupReport.ok, true);

  // 8. Multi-Language Static Type & Linter Zero-Tolerance Stop Hook (Pyright & Pyrefly on NO_TOOL_CALL)
  fs.writeFileSync(
    path.join(sandboxRoot, "pyproject.toml"),
    '[project]\nname = "sandbox-app"\nversion = "0.1.0"\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(sandboxRoot, ".agents", "harness.json"),
    JSON.stringify({
      rootAllowlist: [".venv", "node_modules"],
      docs: { allowlist: { reference: ["vendor-api.pdf"] } },
    })
  );
  const venvBinDir = path.join(sandboxRoot, ".venv", "bin");
  fs.mkdirSync(venvBinDir, { recursive: true });

  const pythonBin = path.join(venvBinDir, "python");
  const pyrightBin = path.join(venvBinDir, "pyright");
  const pyreflyBin = path.join(venvBinDir, "pyrefly");

  fs.writeFileSync(pythonBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(
    pyrightBin,
    `#!/bin/sh\nprintf '%s\\n' '{"generalDiagnostics":[{"file":"src/app.py","severity":"warning","message":"Type of x is partially unknown","rule":"reportUnknownVariableType","range":{"start":{"line":9,"character":4}}}],"summary":{"errorCount":0,"warningCount":1}}'\nexit 0\n`,
    { mode: 0o755 }
  );
  fs.writeFileSync(
    pyreflyBin,
    `#!/bin/sh\nprintf '%s\\n' '{"errors":[{"path":"src/app.py","line":12,"column":1,"severity":"error","name":"bad-return","concise_description":"Expected int, got str"}]}'\nexit 1\n`,
    { mode: 0o755 }
  );
  fs.chmodSync(pythonBin, 0o755);
  fs.chmodSync(pyrightBin, 0o755);
  fs.chmodSync(pyreflyBin, 0o755);

  // 8a. Non-normal termination guard: USER_CANCELED and MAX_INVOCATIONS must output {"decision":"stop"} and exit 0 even when typecheck/doctor has errors
  const badTestForCancel = path.join(testsDir, "test_phase99.py");
  fs.writeFileSync(badTestForCancel, "# triggers TST001\n", "utf8");
  for (const reason of ["USER_CANCELED", "MAX_INVOCATIONS"]) {
    const cancelRes = runCli(sandboxRoot, ["hook", "run", "--agent"], {
      input: JSON.stringify({ terminationReason: reason }),
    });
    assert.equal(cancelRes.status, 0, `Expected exit 0 for ${reason}, got ${cancelRes.status}`);
    const cancelJson = JSON.parse(cancelRes.stdout.trim());
    assert.equal(cancelJson.decision, "stop");
  }
  fs.rmSync(badTestForCancel, { force: true });

  // 8b. Pyright & Pyrefly strict error/warning blocking on pre-commit / explicit hook run
  const blockHookRes = runCli(sandboxRoot, ["hook", "run"]);
  assert.equal(blockHookRes.status, 1);
  assert.ok(blockHookRes.stderr.includes("[pyright]"), "Stderr should include [pyright]");
  assert.ok(blockHookRes.stderr.includes("src/app.py:10:5"), "Stderr should include 1-based pyright location src/app.py:10:5");
  assert.ok(blockHookRes.stderr.includes("reportUnknownVariableType"), "Stderr should include reportUnknownVariableType");
  assert.ok(blockHookRes.stderr.includes("[pyrefly]"), "Stderr should include [pyrefly]");
  assert.ok(blockHookRes.stderr.includes("src/app.py:12:1"), "Stderr should include pyrefly location src/app.py:12:1");
  assert.ok(blockHookRes.stderr.includes("bad-return"), "Stderr should include bad-return");

  // Update pyright and pyrefly to output 0 errors and 0 warnings
  fs.writeFileSync(
    pyrightBin,
    `#!/bin/sh\nprintf '%s\\n' '{"generalDiagnostics":[],"summary":{"errorCount":0,"warningCount":0}}'\nexit 0\n`,
    { mode: 0o755 }
  );
  fs.writeFileSync(
    pyreflyBin,
    `#!/bin/sh\nprintf '%s\\n' '{"errors":[]}'\nexit 0\n`,
    { mode: 0o755 }
  );
  fs.chmodSync(pyrightBin, 0o755);
  fs.chmodSync(pyreflyBin, 0o755);

  const allowHookRes = runCli(sandboxRoot, ["hook", "run"]);
  assert.equal(allowHookRes.status, 0, allowHookRes.stderr);

  // 8c. Ruff (Python Linter) blocking on explicit hook run
  const ruffBin = path.join(venvBinDir, "ruff");
  const ruffPayload = JSON.stringify([
    {
      code: "F401",
      filename: "src/app.py",
      location: { row: 3, column: 8 },
      message: "`os` imported but unused",
    },
  ]);
  fs.writeFileSync(
    ruffBin,
    `#!/bin/sh\nprintf '%s\\n' '${ruffPayload}'\nexit 1\n`,
    { mode: 0o755 }
  );
  fs.chmodSync(ruffBin, 0o755);

  const ruffBlockRes = runCli(sandboxRoot, ["hook", "run"]);
  assert.equal(ruffBlockRes.status, 1);
  assert.ok(ruffBlockRes.stderr.includes("[ruff]"), "Stderr should include [ruff]");
  assert.ok(ruffBlockRes.stderr.includes("src/app.py:3:8"), "Stderr should include src/app.py:3:8");
  assert.ok(ruffBlockRes.stderr.includes("F401"), "Stderr should include F401");
  assert.ok(ruffBlockRes.stderr.includes("imported but unused"), "Stderr should include imported but unused");

  // 8d. ESLint (JS/TS Linter) blocking on explicit hook run
  fs.writeFileSync(path.join(sandboxRoot, "eslint.config.js"), "export default [];\n", "utf8");
  const nodeBinDir = path.join(sandboxRoot, "node_modules", ".bin");
  fs.mkdirSync(nodeBinDir, { recursive: true });
  const eslintBin = path.join(nodeBinDir, "eslint");
  const eslintPayload = JSON.stringify([
    {
      filePath: "src/index.js",
      errorCount: 1,
      warningCount: 0,
      messages: [
        {
          ruleId: "no-unused-vars",
          severity: 2,
          message: "'x' is assigned a value but never used.",
          line: 7,
          column: 10,
        },
      ],
    },
  ]).replace(/'/g, "'\\''");
  fs.writeFileSync(
    eslintBin,
    `#!/bin/sh\nprintf '%s\\n' '${eslintPayload}'\nexit 1\n`,
    { mode: 0o755 }
  );
  fs.chmodSync(eslintBin, 0o755);

  const eslintBlockRes = runCli(sandboxRoot, ["hook", "run"]);
  assert.equal(eslintBlockRes.status, 1);
  assert.ok(eslintBlockRes.stderr.includes("[eslint]"), "Stderr should include [eslint]");
  assert.ok(eslintBlockRes.stderr.includes("src/index.js:7:10"), "Stderr should include src/index.js:7:10");
  assert.ok(eslintBlockRes.stderr.includes("no-unused-vars"), "Stderr should include no-unused-vars");
  assert.ok(eslintBlockRes.stderr.includes("never used"), "Stderr should include never used");

  // 8e. Clean pass when both Ruff and ESLint output []
  fs.writeFileSync(
    ruffBin,
    `#!/bin/sh\nprintf '%s\\n' '[]'\nexit 0\n`,
    { mode: 0o755 }
  );
  fs.writeFileSync(
    eslintBin,
    `#!/bin/sh\nprintf '%s\\n' '[]'\nexit 0\n`,
    { mode: 0o755 }
  );
  fs.chmodSync(ruffBin, 0o755);
  fs.chmodSync(eslintBin, 0o755);

  const linterCleanRes = runCli(sandboxRoot, ["hook", "run"]);
  assert.equal(linterCleanRes.status, 0, linterCleanRes.stderr);

  // 9. Git Worktree Metadata & Ghost Directory GC (harness hook install --git & harness clean --worktrees)
  assert.equal(
    spawnSync("git", ["init"], { cwd: sandboxRoot, encoding: "utf8", timeout: 5000 }).status,
    0
  );
  assert.equal(
    spawnSync("git", ["config", "user.name", "Harness Test"], { cwd: sandboxRoot, encoding: "utf8", timeout: 5000 }).status,
    0
  );
  assert.equal(
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: sandboxRoot, encoding: "utf8", timeout: 5000 }).status,
    0
  );
  assert.equal(
    spawnSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: sandboxRoot, encoding: "utf8", timeout: 5000 }).status,
    0
  );

  const externalContainer = path.join(sandboxRoot, "work", "wt-container");
  const wtGhostDir = path.join(externalContainer, "wt-ghost");
  const wtAddRes = spawnSync("git", ["worktree", "add", "-b", "feat/wt-ghost", wtGhostDir], {
    cwd: sandboxRoot,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(wtAddRes.status, 0, wtAddRes.stderr);

  const hookGitFromWtRes = runCli(wtGhostDir, ["hook", "install", "--git"]);
  assert.equal(hookGitFromWtRes.status, 0, hookGitFromWtRes.stderr);
  const refTxHookPath = path.join(sandboxRoot, ".git", "hooks", "reference-transaction");
  assert.equal(fs.existsSync(refTxHookPath), true, "reference-transaction hook should exist in common .git/hooks");
  assert.ok(
    (fs.statSync(refTxHookPath).mode & 0o111) !== 0,
    "reference-transaction hook must be executable"
  );

  const hookGitFromRootRes = runCli(sandboxRoot, ["hook", "install", "--git"]);
  assert.equal(hookGitFromRootRes.status, 0, hookGitFromRootRes.stderr);
  assert.equal(fs.existsSync(refTxHookPath), true);

  // PROP-06: Verify pre-commit hook exports node_modules/.bin, .venv/bin, and .cargo/bin
  const preCommitHookContent = fs.readFileSync(
    path.join(sandboxRoot, ".git", "hooks", "pre-commit"),
    "utf8"
  );
  assert.ok(preCommitHookContent.includes("$PWD/node_modules/.bin"));
  assert.ok(preCommitHookContent.includes("$PWD/.venv/bin"));
  assert.ok(preCommitHookContent.includes("$HOME/.cargo/bin"));
  assert.ok(preCommitHookContent.includes("--staged"));

  // Issue #1: Respect custom core.hooksPath and .git regular file (gitdir:) via `git rev-parse --git-path hooks`
  const customHooksDir = path.join(sandboxRoot, ".githooks");
  assert.equal(
    spawnSync("git", ["config", "core.hooksPath", ".githooks"], {
      cwd: sandboxRoot,
      encoding: "utf8",
      timeout: 5000,
    }).status,
    0
  );
  const hookCustomGitRes = runCli(sandboxRoot, ["hook", "install", "--git"]);
  assert.equal(hookCustomGitRes.status, 0, hookCustomGitRes.stderr);
  const customPreCommitPath = path.join(customHooksDir, "pre-commit");
  const customRefTxPath = path.join(customHooksDir, "reference-transaction");
  assert.equal(
    fs.existsSync(customPreCommitPath),
    true,
    "harness hook install --git must install pre-commit into configured core.hooksPath (.githooks)"
  );
  assert.ok(
    (fs.statSync(customPreCommitPath).mode & 0o111) !== 0,
    "pre-commit hook in core.hooksPath must be executable"
  );
  assert.equal(
    fs.existsSync(customRefTxPath),
    true,
    "harness hook install --git must install reference-transaction into configured core.hooksPath (.githooks)"
  );
  assert.ok(
    (fs.statSync(customRefTxPath).mode & 0o111) !== 0,
    "reference-transaction hook in core.hooksPath must be executable"
  );

  // Also verify default `harness hook install` (without --git) respects core.hooksPath
  fs.rmSync(customHooksDir, { recursive: true, force: true });
  const hookCustomDefaultRes = runCli(sandboxRoot, ["hook", "install"]);
  assert.equal(hookCustomDefaultRes.status, 0, hookCustomDefaultRes.stderr);
  assert.equal(
    fs.existsSync(customPreCommitPath),
    true,
    "harness hook install must install pre-commit into configured core.hooksPath (.githooks)"
  );
  assert.equal(
    fs.existsSync(customRefTxPath),
    true,
    "harness hook install must install reference-transaction into configured core.hooksPath (.githooks)"
  );

  // Clean up core.hooksPath and .githooks, then verify `harness hook install` (without --git) inside linked worktree (.git regular file)
  assert.equal(
    spawnSync("git", ["config", "--unset", "core.hooksPath"], {
      cwd: sandboxRoot,
      encoding: "utf8",
      timeout: 5000,
    }).status,
    0
  );
  fs.rmSync(customHooksDir, { recursive: true, force: true });
  const commonPreCommitPath = path.join(sandboxRoot, ".git", "hooks", "pre-commit");
  fs.rmSync(commonPreCommitPath, { force: true });
  fs.rmSync(refTxHookPath, { force: true });
  assert.equal(
    fs.statSync(path.join(wtGhostDir, ".git")).isFile(),
    true,
    "Linked worktree .git must be a regular file (gitdir pointer)"
  );
  const hookDefaultFromWtRes = runCli(wtGhostDir, ["hook", "install"]);
  assert.equal(hookDefaultFromWtRes.status, 0, hookDefaultFromWtRes.stderr);
  assert.equal(
    fs.existsSync(commonPreCommitPath),
    true,
    "harness hook install inside linked worktree (.git file) must install pre-commit into resolved hooks dir"
  );
  assert.ok(
    (fs.statSync(commonPreCommitPath).mode & 0o111) !== 0,
    "pre-commit hook installed from linked worktree must be executable"
  );
  assert.equal(
    fs.existsSync(refTxHookPath),
    true,
    "harness hook install inside linked worktree (.git file) must install reference-transaction into resolved hooks dir"
  );
  assert.ok(
    (fs.statSync(refTxHookPath).mode & 0o111) !== 0,
    "reference-transaction hook installed from linked worktree must be executable"
  );
  fs.rmSync(path.join(wtGhostDir, ".agents"), { recursive: true, force: true });

  assert.equal(
    spawnSync("git", ["update-server-info"], { cwd: sandboxRoot, encoding: "utf8", timeout: 5000 }).status,
    0
  );
  const infoRefsPath = path.join(sandboxRoot, ".git", "info", "refs");
  assert.equal(fs.existsSync(infoRefsPath), true);
  assert.ok(fs.readFileSync(infoRefsPath, "utf8").includes("feat/wt-ghost"));

  const projectsConfigDir = path.join(sandboxRoot, "work", "projects-config");
  const customAgentWtContainer = path.join(
    sandboxRoot,
    "work",
    "custom-agent-worktrees",
    path.basename(sandboxRoot)
  );
  const strayAgentGhostDir = path.join(customAgentWtContainer, "orphan-agent-wt");
  const unrelatedExternalDir = path.join(sandboxRoot, "work", "unrelated-user-dir");
  const importantFilePath = path.join(unrelatedExternalDir, "important.txt");
  fs.mkdirSync(projectsConfigDir, { recursive: true });
  fs.mkdirSync(strayAgentGhostDir, { recursive: true });
  fs.mkdirSync(unrelatedExternalDir, { recursive: true });
  fs.writeFileSync(importantFilePath, "critical user data\n", "utf8");

  fs.mkdirSync(path.join(sandboxRoot, ".agents"), { recursive: true });
  fs.writeFileSync(
    path.join(sandboxRoot, ".agents", "harness.json"),
    JSON.stringify(
      {
        rootAllowlist: [".venv", "node_modules"],
        docs: { allowlist: { reference: ["vendor-api.pdf"] } },
        worktreeAgents: [
          {
            agent: "custom-agent",
            worktreeContainers: ["{repoRoot}/work/custom-agent-worktrees/{repo}"],
            projectRegistryDirs: ["{repoRoot}/work/projects-config"],
          },
        ],
      },
      null,
      2
    ),
    "utf8"
  );

  const projectJsonPath = path.join(projectsConfigDir, "test-project.json");
  fs.writeFileSync(
    projectJsonPath,
    JSON.stringify(
      {
        id: "test-project-id",
        name: "blackbox-test-repo",
        projectResources: {
          resources: [
            {
              gitFolder: {
                folderUri: pathToFileURL(sandboxRoot).href,
                defaultBranch: "feat/wt-ghost",
              },
            },
          ],
        },
        environments: {
          environments: [
            {
              id: "env-ghost",
              name: "wt-ghost",
              resources: {
                resources: [{ folderUri: pathToFileURL(wtGhostDir).href }],
              },
            },
            {
              id: "env-unrelated-external",
              name: "unrelated-user-dir",
              resources: {
                resources: [{ folderUri: pathToFileURL(unrelatedExternalDir).href }],
              },
            },
          ],
        },
      },
      null,
      2
    ),
    "utf8"
  );

  // Simulate messy worktree teardown: remove .git pointer file inside wt-ghost, leaving ghost directory and stale .git/worktrees/wt-ghost metadata
  fs.rmSync(path.join(wtGhostDir, ".git"), { force: true });
  const wtMetaDir = path.join(sandboxRoot, ".git", "worktrees", "wt-ghost");
  assert.equal(fs.existsSync(wtMetaDir), true, ".git/worktrees/wt-ghost should still exist before clean --worktrees");

  const cleanWtRes = runCli(sandboxRoot, ["clean", "--worktrees"]);
  assert.equal(cleanWtRes.status, 0, cleanWtRes.stderr);
  assert.equal(fs.existsSync(wtMetaDir), false, ".git/worktrees/wt-ghost should be pruned");
  assert.equal(fs.existsSync(wtGhostDir), false, "Orphaned ghost directory wt-ghost should be removed");
  assert.equal(fs.existsSync(externalContainer), false, "Now-empty parent container should be removed");
  assert.equal(
    fs.existsSync(strayAgentGhostDir),
    false,
    "Orphaned worktree inside declaratively configured agent worktreeContainers should be removed"
  );
  assert.equal(
    fs.existsSync(unrelatedExternalDir),
    true,
    "Directory referenced by stale environment outside worktreeContainerDirs must NOT be deleted"
  );
  assert.equal(
    fs.existsSync(importantFilePath),
    true,
    "Files inside directory outside worktreeContainerDirs must be preserved"
  );

  const afterGhostPruneProj = JSON.parse(fs.readFileSync(projectJsonPath, "utf8"));
  assert.equal(
    afterGhostPruneProj.environments,
    undefined,
    "Stale worktree environment should be removed from project config JSON"
  );

  const delBranchRes = spawnSync("git", ["branch", "-D", "feat/wt-ghost"], {
    cwd: sandboxRoot,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(delBranchRes.status, 0, delBranchRes.stderr);

  const cleanAfterBranchDelRes = runCli(sandboxRoot, ["clean", "--worktrees"]);
  assert.equal(cleanAfterBranchDelRes.status, 0, cleanAfterBranchDelRes.stderr);
  assert.equal(
    fs.readFileSync(infoRefsPath, "utf8").includes("feat/wt-ghost"),
    false,
    ".git/info/refs should no longer contain deleted branch feat/wt-ghost"
  );
  assert.equal(
    fs.existsSync(path.join(sandboxRoot, ".git", "refs", "heads", "feat")),
    false,
    "Empty ref namespace directory .git/refs/heads/feat should be removed"
  );
  const afterBranchDelProj = JSON.parse(fs.readFileSync(projectJsonPath, "utf8"));
  assert.notEqual(
    afterBranchDelProj.projectResources.resources[0].gitFolder.defaultBranch,
    "feat/wt-ghost",
    "defaultBranch pointing to a deleted branch should be reconciled to active main repo branch"
  );

  // 10. PROP-08: Worktree cleanup liveness protection (mtime cooldown & .git/index.lock guard)
  const coolingWtDir = path.join(customAgentWtContainer, "concurrent-checkout-wt");
  fs.mkdirSync(coolingWtDir, { recursive: true });
  fs.writeFileSync(path.join(coolingWtDir, "checking-out.txt"), "in progress\n", "utf8");
  const cleanCoolingRes = runCli(sandboxRoot, ["clean", "--worktrees"]);
  assert.equal(cleanCoolingRes.status, 0);
  assert.equal(
    fs.existsSync(coolingWtDir),
    true,
    "Non-empty worktree dir within mtime cooldown window must NOT be deleted"
  );

  // Also test .git/index.lock guard on empty dir
  const lockedEmptyWtDir = path.join(customAgentWtContainer, "locked-wt");
  fs.mkdirSync(lockedEmptyWtDir, { recursive: true });
  const gitIndexLock = path.join(sandboxRoot, ".git", "index.lock");
  fs.writeFileSync(gitIndexLock, "lock\n", "utf8");
  runCli(sandboxRoot, ["clean", "--worktrees"]);
  assert.equal(
    fs.existsSync(lockedEmptyWtDir),
    true,
    "Worktree GC must abort when .git/index.lock is active"
  );
  fs.rmSync(gitIndexLock, { force: true });
  fs.rmSync(coolingWtDir, { recursive: true, force: true });
  fs.rmSync(lockedEmptyWtDir, { recursive: true, force: true });

  // 11. PROP-07: worktreeSharedPaths auto-symlinking in linked Git worktrees
  fs.appendFileSync(path.join(sandboxRoot, ".gitignore"), "\ntests/fixtures/\n.env.test\n", "utf8");
  const mainFixturesDir = path.join(sandboxRoot, "tests", "fixtures");
  fs.mkdirSync(mainFixturesDir, { recursive: true });
  fs.writeFileSync(path.join(mainFixturesDir, "sample.json"), '{"id":1}\n', "utf8");
  fs.writeFileSync(path.join(sandboxRoot, ".env.test"), "TEST_MODE=1\n", "utf8");
  fs.writeFileSync(
    path.join(sandboxRoot, ".agents", "harness.json"),
    JSON.stringify(
      {
        rootAllowlist: [".venv", "node_modules"],
        docs: { allowlist: { reference: ["vendor-api.pdf"] } },
        worktreeSharedPaths: ["tests/fixtures", ".env.test"],
      },
      null,
      2
    ),
    "utf8"
  );
  const linkedWtDir = path.join(sandboxRoot, "work", "wt-shared-test");
  assert.equal(
    spawnSync("git", ["worktree", "add", "-b", "feat/wt-shared", linkedWtDir], {
      cwd: sandboxRoot,
      encoding: "utf8",
      timeout: 5000,
    }).status,
    0
  );
  assert.equal(fs.existsSync(path.join(linkedWtDir, "tests", "fixtures", "sample.json")), false);
  assert.equal(fs.existsSync(path.join(linkedWtDir, ".env.test")), false);

  const runInWtRes = runCli(linkedWtDir, ["run", "check-shared", "--", "node", "-e", "process.exit(0)"]);
  assert.equal(runInWtRes.status, 0, runInWtRes.stderr);
  assert.equal(
    fs.existsSync(path.join(linkedWtDir, "tests", "fixtures", "sample.json")),
    true,
    "tests/fixtures should be auto-symlinked into linked worktree"
  );
  assert.equal(
    fs.lstatSync(path.join(linkedWtDir, "tests", "fixtures")).isSymbolicLink(),
    true
  );
  assert.equal(
    fs.existsSync(path.join(linkedWtDir, ".env.test")),
    true,
    ".env.test should be auto-symlinked into linked worktree"
  );
  spawnSync("git", ["worktree", "remove", "--force", linkedWtDir], {
    cwd: sandboxRoot,
    encoding: "utf8",
    timeout: 5000,
  });
  spawnSync("git", ["branch", "-D", "feat/wt-shared"], {
    cwd: sandboxRoot,
    encoding: "utf8",
    timeout: 5000,
  });

  // 12. PROP-09 (DIR001) & PROP-11 (Git-aware dynamic scanner)
  const genericRootDirs = [".git", ".agents", "bin", "src", "docs", "tests", "work", "artifacts", "experiments", "dist"];
  const projectRootDirs = [".github", ".vscode", "node_modules", "apps", "packages", "public", "templates", "tools", "config", "prisma", "build"];
  const originalIgnore = fs.readFileSync(path.join(sandboxRoot, ".gitignore"), "utf8");
  fs.writeFileSync(
    path.join(sandboxRoot, ".agents", "harness.json"),
    JSON.stringify({
      rootAllowlist: [".venv"],
      docs: { allowlist: { reference: ["vendor-api.pdf"] } },
    })
  );
  for (const name of projectRootDirs) {
    assert.equal(spawnSync("git", ["check-ignore", "--", `${name}/`], {
      cwd: sandboxRoot, encoding: "utf8", timeout: 5000,
    }).status, 1, `${name} fixture must not be Git-ignored`);
  }
  for (const name of [...genericRootDirs, ...projectRootDirs]) {
    fs.mkdirSync(path.join(sandboxRoot, name), { recursive: true });
  }
  for (const name of projectRootDirs) {
    fs.writeFileSync(path.join(sandboxRoot, name, "directory-contract.txt"), "fixture\n");
  }
  const rogueResearchDir = path.join(sandboxRoot, "docs", "research");
  const rogueAssetsDir = path.join(sandboxRoot, "docs", "assets");
  fs.mkdirSync(rogueResearchDir, { recursive: true });
  fs.mkdirSync(rogueAssetsDir, { recursive: true });
  fs.writeFileSync(path.join(rogueResearchDir, "notes.md"), "# Notes\n", "utf8");
  fs.writeFileSync(path.join(rogueAssetsDir, "diagram.svg"), "<svg/>\n", "utf8");
  const rogueRootPng = path.join(sandboxRoot, "frame_00.png");
  fs.writeFileSync(rogueRootPng, "binary-png-data", "utf8");
  const rootScriptsDir = path.join(sandboxRoot, "scripts");
  fs.mkdirSync(rootScriptsDir, { recursive: true });
  fs.writeFileSync(path.join(rootScriptsDir, "task.js"), "console.log('task');\n", "utf8");

  const dir001Report = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  const rejectedRootDirs = dir001Report.diagnostics
    .filter((d) => d.code === "DIR001").map((d) => d.file);
  assert.deepEqual(genericRootDirs.filter((name) => rejectedRootDirs.includes(name)), [],
    "Generic harness directories must remain allowed without project declarations");
  assert.deepEqual(projectRootDirs.filter((name) => !rejectedRootDirs.includes(name)), [],
    "Every non-ignored technology or editor directory must require explicit rootAllowlist declaration");
  assert.ok(
    dir001Report.diagnostics.some((d) => d.code === "DIR001" && d.file === "scripts"),
    "Root scripts/ directory must trigger DIR001 unless explicitly allowed by the project"
  );
  assert.ok(
    dir001Report.diagnostics.some((d) => d.code === "DIR001" && d.file === "docs/research"),
    "Unauthorized docs/research/ directory must trigger DIR001"
  );
  assert.ok(
    dir001Report.diagnostics.some((d) => d.code === "DIR001" && d.file === "docs/assets"),
    "Non-standard docs/assets/ directory must trigger DIR001 (only the 3 standard docs/ subdirectories are allowed)"
  );
  const rootPngDiag = dir001Report.diagnostics.find(
    (d) => d.code === "DIR001" && d.file === "frame_00.png"
  );
  assert.ok(rootPngDiag, "Stray root binary screenshot frame_00.png must trigger DIR001");
  assert.ok(
    rootPngDiag.fix &&
      rootPngDiag.fix.includes("work/") &&
      !rootPngDiag.fix.includes("docs/reference/") &&
      !rootPngDiag.fix.includes("docs/assets/"),
    "Root binary file DIR001 fix hint must suggest 'work/' or 'rootAllowlist' rather than 'docs/reference/' or 'docs/assets/'"
  );

  // Explicit project rootAllowlist entries clear root DIR001 for files and directories
  fs.rmSync(rogueResearchDir, { recursive: true, force: true });
  fs.rmSync(rogueAssetsDir, { recursive: true, force: true });
  fs.writeFileSync(
    path.join(sandboxRoot, ".agents", "harness.json"),
    JSON.stringify(
      {
        rootAllowlist: [".venv", "frame_*.png", "scripts", ...projectRootDirs],
        docs: { allowlist: { reference: ["vendor-api.pdf"] } },
      },
      null,
      2
    ),
    "utf8"
  );
  const projectConfigPath = path.join(sandboxRoot, ".agents", "harness.json");
  const projectConfigBefore = fs.readFileSync(projectConfigPath, "utf8");
  for (const command of ["init", "sync"]) {
    assert.equal(runCli(sandboxRoot, [command]).status, 0);
    assert.equal(fs.readFileSync(projectConfigPath, "utf8"), projectConfigBefore,
      `${command} must preserve the project's explicit rootAllowlist unchanged`);
  }
  const allowRootReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.equal(
    allowRootReport.diagnostics.some((d) => d.code === "DIR001"),
    false,
    "rootAllowlist should allow frame_00.png via frame_*.png and explicitly allow scripts/"
  );
  fs.rmSync(rogueRootPng, { force: true });
  fs.rmSync(rootScriptsDir, { recursive: true, force: true });
  for (const name of projectRootDirs) {
    fs.rmSync(path.join(sandboxRoot, name), { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(sandboxRoot, ".gitignore"), originalIgnore);

  // PROP-11: Git-ignored custom directory with broken links must NOT be scanned by doctor
  fs.appendFileSync(path.join(sandboxRoot, ".gitignore"), "\ncustom_venv/\n", "utf8");
  const customVenvDir = path.join(sandboxRoot, "custom_venv");
  fs.mkdirSync(customVenvDir, { recursive: true });
  fs.writeFileSync(
    path.join(customVenvDir, "broken.md"),
    "根据你的要求 see [dead](missing.md)\n",
    "utf8"
  );
  const gitAwareReport = JSON.parse(
    runCli(sandboxRoot, ["doctor", "--json"], {
      env: { ...process.env, HARNESS_ALLOW_PROTECTED: "1" },
    }).stdout
  );
  assert.equal(
    gitAwareReport.diagnostics.length,
    0,
    `Git-ignored directory custom_venv/ must not trigger DIR001, LNK001, or VOX001, got: ${JSON.stringify(gitAwareReport.diagnostics)}`
  );
  fs.rmSync(customVenvDir, { recursive: true, force: true });

  // 13. PROP-05 (TST001 Multi-Language TS/Vitest Extension) & PROP-12 (TST004 Subprocess Timeout Guard)
  for (const badTsName of ["test1.test.ts", "test_phase2.spec.ts"]) {
    const p = path.join(testsDir, badTsName);
    fs.writeFileSync(
      p,
      'describe("TestCompiler", () => { it("test_input_renders_html", () => {}); });\n',
      "utf8"
    );
    const rep = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
    assert.ok(
      rep.diagnostics.some((d) => d.code === "TST001" && d.file.endsWith(badTsName)),
      `Expected ${badTsName} to trigger TST001`
    );
    fs.rmSync(p, { force: true });
  }

  const tsTestFile = path.join(testsDir, "compiler.test.ts");
  fs.writeFileSync(
    tsTestFile,
    'describe("Compiler", () => {\n  it("renders \'bold\' text", () => {});\n});\n',
    "utf8"
  );
  const badTsHierarchyReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(
    badTsHierarchyReport.diagnostics.some(
      (d) => d.code === "TST001" && d.message.includes('describe("Test<Subject>"')
    ),
    'Missing describe("Test<Subject>") in TS test should trigger TST001'
  );
  assert.ok(
    badTsHierarchyReport.diagnostics.some(
      (d) => d.code === "TST001" && d.message.includes("renders 'bold' text")
    ),
    'Non-conforming it("renders \'bold\' text") with embedded single quotes in TS test should trigger TST001'
  );

  // JS/TS test file with NO describe() or it() blocks at all must also trigger TST001
  fs.writeFileSync(tsTestFile, 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n', "utf8");
  const zeroDescribeReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(
    zeroDescribeReport.diagnostics.some(
      (d) => d.code === "TST001" && d.file.endsWith("compiler.test.ts")
    ),
    "JS/TS test file without describe('Test<Subject>') + it('test_...') must trigger TST001"
  );

  // Multiline describe(\n "Test...", ...) and second non-conforming top-level describe("BadSuite", ...)
  fs.writeFileSync(
    tsTestFile,
    'describe(\n  "TestCompiler",\n  () => {\n    it(\n      "bad multiline name",\n      () => {}\n    );\n  }\n);\ndescribe("BadSuite", () => {\n  it("test_valid_case_passes", () => {});\n});\n',
    "utf8"
  );
  const multilineTsReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(
    multilineTsReport.diagnostics.some(
      (d) => d.code === "TST001" && d.message.includes("'BadSuite'")
    ),
    "Second top-level describe('BadSuite') must trigger TST001 even when first describe is valid"
  );
  assert.ok(
    multilineTsReport.diagnostics.some(
      (d) => d.code === "TST001" && d.message.includes("bad multiline name")
    ),
    "Multiline it(\\n 'bad multiline name', ...) must trigger TST001"
  );

  // Valid TS test hierarchy + regex literal containing backtick/quote + TST004 subprocess without timeout check
  fs.writeFileSync(
    tsTestFile,
    'import { spawnSync } from "node:child_process";\nconst fenceRe = /`/;\nconst quoteRe = /\'/;\ndescribe("TestCompiler", () => {\n  it("test_cjk_delimiter_renders_strong_tag", () => {\n    if (fenceRe.test("`") && !quoteRe.test("x")) {\n      spawnSync("curl", ["--connect-timeout=5", "https://example.com"]);\n    }\n  });\n});\n',
    "utf8"
  );
  const tst004FailReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.equal(
    tst004FailReport.diagnostics.some((d) => d.code === "TST001"),
    false,
    "Valid TS describe('TestCompiler') + it('test_cjk_delimiter_renders_strong_tag') must pass TST001"
  );
  assert.ok(
    tst004FailReport.diagnostics.some((d) => d.code === "TST004"),
    "spawnSync without timeout option after regex literal /`/ must still trigger TST004 (regex literal must not desynchronize string masking)"
  );

  // Adding timeout option and RegExp.prototype.test("...") calls resolves TST004 and passes TST001 without false positives
  fs.writeFileSync(
    tsTestFile,
    'import { spawnSync } from "node:child_process";\nconst slugPattern = /^[a-z0-9-]+$/;\ndescribe("TestCompiler", () => {\n  it("test_cjk_delimiter_renders_strong_tag", () => {\n    if (/^bold$/.test("bold") && slugPattern.test("valid-slug")) {\n      spawnSync(\n        "sh",\n        ["-c", "case $x in a) echo ok ;; esac"],\n        { timeout: 5000 }\n      );\n    }\n  });\n});\n',
    "utf8"
  );
  const tst004PassReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.equal(
    tst004PassReport.diagnostics.some((d) => d.code === "TST001"),
    false,
    "RegExp.prototype.test('...') inside TS test file must NOT trigger false-positive TST001"
  );
  assert.equal(
    tst004PassReport.diagnostics.some((d) => d.code === "TST004"),
    false,
    "spawnSync with explicit timeout and unmatched ')' inside string arg must pass TST004"
  );
  fs.rmSync(tsTestFile, { force: true });

  // 14. PROP-01 (TST003 Protected Verifier/Baseline Paths) & PROP-02 (MTX001 Protected Matrix Immutable Columns)
  const verifierFile = path.join(sandboxRoot, "tests", "verifiers", "wechat", "verifier.js");
  fs.mkdirSync(path.dirname(verifierFile), { recursive: true });
  fs.writeFileSync(verifierFile, "// official baseline verifier\nexport const verify = () => true;\n", "utf8");

  const matrixFile = path.join(sandboxRoot, "docs", "runbooks", "source-adaptation-matrix.csv");
  fs.writeFileSync(
    matrixFile,
    'source_id,官方入口 URL,notes,status\ndd-uk,https://www.legislation.gov.uk/all,"official index, line 1\nline 2",pending\ndd-us,https://uscode.house.gov/browse,"us code",pending\n',
    "utf8"
  );

  fs.writeFileSync(
    path.join(sandboxRoot, ".agents", "harness.json"),
    JSON.stringify(
      {
        rootAllowlist: [".venv", "node_modules"],
        docs: {
          allowlist: {
            reference: ["vendor-api.pdf"],
            runbooks: ["source-adaptation-matrix.csv"],
          },
        },
        protectedPaths: ["tests/verifiers/**"],
        protectedMatrices: [
          {
            path: "docs/runbooks/source-adaptation-matrix.csv",
            immutableColumns: ["source_id", "官方入口 URL"],
          },
        ],
      },
      null,
      2
    ),
    "utf8"
  );

  // Untracked file inside protectedPaths must trigger TST003 even before git add
  const preStageReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(
    preStageReport.diagnostics.some(
      (d) => d.code === "TST003" && d.file === "tests/verifiers/wechat/verifier.js"
    ),
    "Untracked file inside protectedPaths must trigger TST003 before staging"
  );

  assert.equal(
    spawnSync("git", ["add", "-A"], { cwd: sandboxRoot, encoding: "utf8", timeout: 5000 }).status,
    0
  );
  // Without HARNESS_ALLOW_PROTECTED=1, pre-commit hook blocks committing changes to protectedPaths
  const envWithoutProtected = { ...process.env, HARNESS_BIN: CLI_BIN };
  delete envWithoutProtected.HARNESS_ALLOW_PROTECTED;
  delete envWithoutProtected.HARNESS_ALLOW_PROTECTED_PATHS;
  assert.equal(
    spawnSync("git", ["commit", "-m", "chore: lock verifiers and matrix baseline"], {
      cwd: sandboxRoot,
      encoding: "utf8",
      timeout: 5000,
      env: envWithoutProtected,
    }).status,
    1,
    "pre-commit hook must block committing protectedPaths without HARNESS_ALLOW_PROTECTED=1"
  );
  // With HARNESS_ALLOW_PROTECTED=1, initial baseline commit is authorized
  assert.equal(
    spawnSync("git", ["commit", "-m", "chore: lock verifiers and matrix baseline"], {
      cwd: sandboxRoot,
      encoding: "utf8",
      timeout: 5000,
      env: { ...envWithoutProtected, HARNESS_ALLOW_PROTECTED: "1" },
    }).status,
    0
  );
  assert.equal(runCli(sandboxRoot, ["doctor"]).status, 0);

  // Inserting a new row at the top of the protected CSV while keeping baseline rows intact must NOT trigger MTX001
  fs.writeFileSync(
    matrixFile,
    'source_id,官方入口 URL,notes,status\ndd-new,https://new.example.gov/index,"new source",pending\ndd-uk,https://www.legislation.gov.uk/all,"official index, line 1\nline 2",adapted\ndd-us,https://uscode.house.gov/browse,"us code",pending\n',
    "utf8"
  );
  const insertedRowReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.equal(
    insertedRowReport.diagnostics.some((d) => d.code === "MTX001"),
    false,
    "Inserting a new row at the top of a protected CSV must NOT trigger false-positive MTX001 when baseline rows are intact"
  );

  // Tamper with protected verifier (even adding // harness-ignore TST003 inside it!) and immutable matrix URL column (with inserted row at top)
  fs.writeFileSync(
    verifierFile,
    "// harness-ignore TST003: agent attempting to self-authorize verifier edit\nexport const verify = () => true;\n",
    "utf8"
  );
  fs.writeFileSync(
    matrixFile,
    'source_id,官方入口 URL,notes,status\ndd-new,https://new.example.gov/index,"new source",pending\ndd-uk,https://example.com/single-article.html,"updated note, line 1\nline 2",adapted\ndd-us,https://uscode.house.gov/browse,"us code",pending\n',
    "utf8"
  );

  const tamperReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(
    tamperReport.diagnostics.some(
      (d) => d.code === "TST003" && d.file === "tests/verifiers/wechat/verifier.js"
    ),
    "Modifying protected verifier file must trigger TST003 even if // harness-ignore TST003 is injected into the file"
  );
  assert.ok(
    tamperReport.diagnostics.some(
      (d) =>
        d.code === "MTX001" &&
        d.file === "docs/runbooks/source-adaptation-matrix.csv" &&
        d.message.includes("官方入口 URL") &&
        d.message.includes("https://www.legislation.gov.uk/all")
    ),
    "Modifying immutable column '官方入口 URL' on a shifted row must trigger MTX001 with the matched row's HEAD value"
  );

  // HARNESS_ALLOW_PROTECTED=1 bypasses both TST003 and MTX001 when maintainer authorizes baseline update
  const bypassReport = JSON.parse(
    runCli(sandboxRoot, ["doctor", "--json"], {
      env: { ...process.env, HARNESS_ALLOW_PROTECTED: "1" },
    }).stdout
  );
  assert.equal(
    bypassReport.diagnostics.some((d) => d.code === "TST003" || d.code === "MTX001"),
    false,
    "HARNESS_ALLOW_PROTECTED=1 must bypass both TST003 and MTX001"
  );

  // Running harness hook run --agent auto-reverts tampered matrix cell while preserving the newly inserted top row, multiline 'notes', and 'status'
  const mtxHookRes = runCli(sandboxRoot, ["hook", "run", "--agent"], {
    input: JSON.stringify({ terminationReason: "NO_TOOL_CALL" }),
  });
  assert.equal(mtxHookRes.status, 2);
  const mtxHookJson = JSON.parse(mtxHookRes.stdout.trim());
  assert.equal(mtxHookJson.decision, "continue");
  assert.ok(mtxHookJson.reason.includes("[MTX001]"));
  assert.ok(mtxHookJson.reason.includes("Auto-reverted"));

  const revertedMatrixContent = fs.readFileSync(matrixFile, "utf8");
  assert.ok(
    revertedMatrixContent.includes('dd-new,https://new.example.gov/index,"new source",pending'),
    "Hook must preserve newly inserted row at the top of the CSV when reverting tampered baseline row"
  );
  assert.ok(
    revertedMatrixContent.includes("https://www.legislation.gov.uk/all"),
    "Hook must auto-revert tampered '官方入口 URL' cell back to HEAD value"
  );
  assert.ok(
    revertedMatrixContent.includes('"updated note, line 1\nline 2",adapted'),
    "Hook must preserve RFC-4180 multiline quoted cell and mutable 'status' column when reverting immutable column"
  );

  // Revert verifier and matrix files and verify clean pass
  spawnSync(
    "git",
    [
      "checkout",
      "HEAD",
      "--",
      "tests/verifiers/wechat/verifier.js",
      "docs/runbooks/source-adaptation-matrix.csv",
    ],
    {
      cwd: sandboxRoot,
      encoding: "utf8",
      timeout: 5000,
    }
  );
  assert.equal(runCli(sandboxRoot, ["doctor"]).status, 0);

  // 15. PROP-12: AST001 (Declarative Layer Dependency Guard) & AST002 (Core Cleanliness Guard)
  const cleanerPy = path.join(sandboxRoot, "src", "wlh", "cleaners", "text.py");
  const cleanerSubTs = path.join(sandboxRoot, "src", "wlh", "cleaners", "sub", "dom.ts");
  const parserPy = path.join(sandboxRoot, "src", "wlh", "processor", "html.py");
  const parserCommentPy = path.join(sandboxRoot, "src", "wlh", "processor", "safe.py");
  fs.mkdirSync(path.dirname(cleanerSubTs), { recursive: true });
  fs.mkdirSync(path.dirname(parserPy), { recursive: true });
  // Test Python `from wlh import processor`
  fs.writeFileSync(
    cleanerPy,
    "from wlh import processor\n\ndef clean(t):\n    return t\n",
    "utf8"
  );
  // Test JS/TS `export const a = "from x";` and un-semicoloned `export { a }` preceding multiline `import {\n  parseDoc,\n} from "../../processor/html"`
  fs.writeFileSync(
    cleanerSubTs,
    'export const a = "from x";\nexport { a }\nimport {\n  parseDoc,\n} from "../../processor/html";\nexport const cleanDom = () => parseDoc();\n',
    "utf8"
  );
  fs.writeFileSync(
    parserPy,
    'from wlh.cleaners.text import clean\n\nSITE_RULE = "dd-uk-101"\n',
    "utf8"
  );
  // Comment mentioning dd-uk-101 and docstring containing fake import must NOT trigger false-positive AST001/AST002
  fs.writeFileSync(
    parserCommentPy,
    '"""\nfrom wlh.unknown_layer import forbidden\n"""\n# Historical note: site rules like dd-uk-101 belong in adapters, not here\nexport_flag = True\n',
    "utf8"
  );

  fs.writeFileSync(
    path.join(sandboxRoot, ".agents", "harness.json"),
    JSON.stringify(
      {
        rootAllowlist: [".venv", "node_modules"],
        docs: {
          allowlist: {
            reference: ["vendor-api.pdf"],
            runbooks: ["source-adaptation-matrix.csv"],
          },
        },
        architecture: {
          layers: [
            { name: "cleaners", path: "src/wlh/cleaners/**", allowImportsFrom: [] },
            { name: "parsers", path: "src/wlh/processor/**", allowImportsFrom: ["cleaners"] },
          ],
          coreCleanliness: [
            {
              paths: ["src/wlh/processor/**"],
              forbiddenPatterns: ["\\bdd-[a-z0-9-]+\\b"],
            },
          ],
        },
      },
      null,
      2
    ),
    "utf8"
  );

  const astReport = JSON.parse(runCli(sandboxRoot, ["doctor", "--json"]).stdout);
  assert.ok(
    astReport.diagnostics.some(
      (d) => d.code === "AST001" && d.file === "src/wlh/cleaners/text.py"
    ),
    "Disallowed Python `from wlh import processor` from cleaners -> parsers must trigger AST001"
  );
  assert.ok(
    astReport.diagnostics.some(
      (d) =>
        d.code === "AST001" &&
        d.file === "src/wlh/cleaners/sub/dom.ts" &&
        d.line === 3
    ),
    "Disallowed multiline TS import after `export const a = 'from x';` and `export { a }` from cleaners/sub -> processor must trigger AST001 at line 3"
  );
  assert.equal(
    astReport.diagnostics.some(
      (d) => d.code === "AST001" && d.file === "src/wlh/processor/html.py"
    ),
    false,
    "Allowed import from parsers -> cleaners must NOT trigger AST001"
  );
  assert.ok(
    astReport.diagnostics.some(
      (d) => d.code === "AST002" && d.file === "src/wlh/processor/html.py"
    ),
    "Forbidden pattern dd-uk-101 in core processor module code must trigger AST002"
  );
  assert.equal(
    astReport.diagnostics.some(
      (d) => d.code === "AST002" && d.file === "src/wlh/processor/safe.py"
    ),
    false,
    "Comment mentioning dd-uk-101 in core module must NOT trigger false-positive AST002"
  );

  fs.rmSync(path.join(sandboxRoot, "src"), { recursive: true, force: true });
  assert.equal(
    spawnSync("git", ["checkout", "HEAD", "--", ".agents/harness.json"], {
      cwd: sandboxRoot,
      encoding: "utf8",
      timeout: 5000,
    }).status,
    0
  );

  // 16. PROP-10: Incremental formatting gate (ruff format --check & prettier --check + --staged)
  fs.writeFileSync(
    ruffBin,
    `#!/bin/sh\nif [ "$1" = "format" ]; then\n  for arg in "$@"; do\n    if [ "$arg" = "src/unstaged_bad.py" ] || [ "$arg" = "src/app.py" ]; then\n      echo "Would reformat: $arg"\n      exit 1\n    fi\n  done\n  exit 0\nfi\nprintf '%s\\n' '[]'\nexit 0\n`,
    { mode: 0o755 }
  );
  fs.chmodSync(ruffBin, 0o755);
  fs.mkdirSync(path.join(sandboxRoot, "src"), { recursive: true });
  fs.writeFileSync(path.join(sandboxRoot, "src", "app.py"), "x=1\n", "utf8");

  const ruffFmtBlockRes = runCli(sandboxRoot, ["hook", "run"]);
  assert.equal(ruffFmtBlockRes.status, 1);
  assert.ok(
    ruffFmtBlockRes.stderr.includes("[ruff-format]") && ruffFmtBlockRes.stderr.includes("src/app.py"),
    "Unformatted Python file must be blocked by [ruff-format] in hook"
  );

  // Test `--staged`: staged formatted file `src/staged_good.py` passes `--staged` even when `src/unstaged_bad.py` is unformatted in working tree
  fs.rmSync(path.join(sandboxRoot, "src", "app.py"), { force: true });
  fs.writeFileSync(path.join(sandboxRoot, "src", "staged_good.py"), "x = 1\n", "utf8");
  fs.writeFileSync(path.join(sandboxRoot, "src", "unstaged_bad.py"), "y=2\n", "utf8");
  assert.equal(
    spawnSync("git", ["add", "src/staged_good.py"], {
      cwd: sandboxRoot,
      encoding: "utf8",
      timeout: 5000,
    }).status,
    0
  );
  const stagedOnlyPassRes = runCli(sandboxRoot, ["hook", "run", "--staged"]);
  assert.equal(
    stagedOnlyPassRes.status,
    0,
    `harness hook run --staged must pass when staged file is clean even if unstaged file is unformatted: ${stagedOnlyPassRes.stderr}`
  );
  // Once unstaged_bad.py is staged, `harness hook run --staged` must fail
  assert.equal(
    spawnSync("git", ["add", "src/unstaged_bad.py"], {
      cwd: sandboxRoot,
      encoding: "utf8",
      timeout: 5000,
    }).status,
    0
  );
  const stagedBadFailRes = runCli(sandboxRoot, ["hook", "run", "--staged"]);
  assert.equal(
    stagedBadFailRes.status,
    1,
    "harness hook run --staged must fail when an unformatted Python file is staged"
  );
  assert.ok(stagedBadFailRes.stderr.includes("src/unstaged_bad.py"));
  spawnSync("git", ["reset", "HEAD", "--", "src/staged_good.py", "src/unstaged_bad.py"], {
    cwd: sandboxRoot,
    encoding: "utf8",
    timeout: 5000,
  });
  fs.rmSync(path.join(sandboxRoot, "src", "staged_good.py"), { force: true });
  fs.rmSync(path.join(sandboxRoot, "src", "unstaged_bad.py"), { force: true });

  // Restore clean ruff mock and test prettier --check via node_modules/.bin/prettier
  fs.writeFileSync(
    ruffBin,
    `#!/bin/sh\nprintf '%s\\n' '[]'\nexit 0\n`,
    { mode: 0o755 }
  );
  fs.chmodSync(ruffBin, 0o755);

  const prettierNodeBinDir = path.join(sandboxRoot, "node_modules", ".bin");
  fs.mkdirSync(prettierNodeBinDir, { recursive: true });
  const prettierBin = path.join(prettierNodeBinDir, "prettier");
  fs.writeFileSync(
    prettierBin,
    `#!/bin/sh\necho "[warn] src/ui.ts"\necho "[warn] Code style issues found in the above file. Run Prettier with --write to fix."\nexit 1\n`,
    { mode: 0o755 }
  );
  fs.chmodSync(prettierBin, 0o755);
  fs.writeFileSync(path.join(sandboxRoot, ".prettierrc"), "{}\n", "utf8");
  fs.writeFileSync(path.join(sandboxRoot, "src", "ui.ts"), "export const x=1;\n", "utf8");

  const prettierBlockRes = runCli(sandboxRoot, ["hook", "run"]);
  assert.equal(prettierBlockRes.status, 1);
  assert.ok(
    prettierBlockRes.stderr.includes("[prettier]") && prettierBlockRes.stderr.includes("src/ui.ts"),
    "Unformatted TS file must be blocked by [prettier] in hook"
  );

  fs.rmSync(path.join(sandboxRoot, "node_modules"), { recursive: true, force: true });
  fs.rmSync(path.join(sandboxRoot, ".prettierrc"), { force: true });
  fs.rmSync(path.join(sandboxRoot, "src"), { recursive: true, force: true });

  // 17. PROP-04: Verify harness sync automatically ensures .agents/hooks.json exists
  fs.rmSync(path.join(sandboxRoot, ".agents", "hooks.json"), { force: true });
  assert.equal(runCli(sandboxRoot, ["sync"]).status, 0);
  assert.equal(
    fs.existsSync(path.join(sandboxRoot, ".agents", "hooks.json")),
    true,
    "harness sync must automatically configure .agents/hooks.json Stop hook"
  );

  console.log("✓ All black-box integration contract tests passed.");
    } finally {
      // Clean up test sandbox
      fs.rmSync(sandboxRoot, { recursive: true, force: true });
    }
  });
});

function withInitializedSandbox(name, fn) {
  const sandboxRoot = path.join(REPO_ROOT, "work", name);
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
  fs.mkdirSync(sandboxRoot, { recursive: true });
  try {
    const initRes = runCli(sandboxRoot, ["init"]);
    assert.equal(initRes.status, 0, initRes.stderr);
    fn(sandboxRoot);
  } finally {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  }
}

describe("TestSpecRemovalContract", () => {
  it("test_init_in_fresh_repo_omits_docs_spec_and_changelog_and_passes_doctor", () => {
    withInitializedSandbox("spec-removal-init", (sandboxRoot) => {
      for (const omittedPath of [
        "docs/spec",
        "CHANGELOG.md",
        "PROJECTS.md",
        "docs/README.md",
        "docs/architecture",
      ]) {
        assert.equal(
          fs.existsSync(path.join(sandboxRoot, omittedPath)),
          false,
          `harness init must NOT create ${omittedPath}`
        );
      }

      const expectedPaths = [
        "docs/adr/TEMPLATE.md",
        "docs/adr/superseded/.gitkeep",
        "docs/standards/.gitkeep",
        "docs/runbooks/.gitkeep",
        "docs/reference/INDEX.md",
        "tests/.gitkeep",
        "README.md",
        "AGENTS.md",
        ".gitignore",
      ];
      for (const relPath of expectedPaths) {
        assert.equal(
          fs.existsSync(path.join(sandboxRoot, relPath)),
          true,
          `harness init must create ${relPath}`
        );
      }

      const docsEntries = fs
        .readdirSync(path.join(sandboxRoot, "docs"))
        .filter((name) => name !== ".DS_Store")
        .sort();
      assert.deepEqual(
        docsEntries,
        ["adr", "reference", "runbooks", "standards"],
        `harness init must create ONLY docs/{adr,reference,runbooks,standards}, got: ${JSON.stringify(docsEntries)}`
      );

      const doctorRes = runCli(sandboxRoot, ["doctor", "--json"]);
      assert.equal(doctorRes.status, 0, doctorRes.stderr || doctorRes.stdout);
      const report = JSON.parse(doctorRes.stdout);
      assert.equal(report.ok, true);
      assert.deepEqual(report.diagnostics, []);
    });
  });

  it("test_doctor_with_docs_spec_directory_fails_with_dir001", () => {
    withInitializedSandbox("spec-removal-dir001", (sandboxRoot) => {
      const specFile = path.join(sandboxRoot, "docs", "spec", "issue#1", "spec.md");
      fs.mkdirSync(path.dirname(specFile), { recursive: true });
      fs.writeFileSync(specFile, "# Issue 1 Spec\n", "utf8");

      const doctorRes = runCli(sandboxRoot, ["doctor", "--json"]);
      assert.notEqual(doctorRes.status, 0, "harness doctor must fail when docs/spec/ exists");
      const report = JSON.parse(doctorRes.stdout);
      assert.equal(report.ok, false);
      assert.ok(
        report.diagnostics.some((d) => d.code === "DIR001" && d.file === "docs/spec"),
        `Expected DIR001 pointing to docs/spec, got: ${JSON.stringify(report.diagnostics)}`
      );
    });
  });

  it("test_spec_new_command_and_spc001_rule_are_removed", () => {
    withInitializedSandbox("spec-removal-cli", (sandboxRoot) => {
      const specNewRes = runCli(sandboxRoot, ["spec", "new", "issue#1"]);
      assert.notEqual(
        specNewRes.status,
        0,
        "harness spec new issue#1 must fail with non-zero exit code"
      );

      const ruleSpcRes = runCli(sandboxRoot, ["rule", "SPC001"]);
      assert.notEqual(
        ruleSpcRes.status,
        0,
        "harness rule SPC001 must fail with non-zero exit code"
      );

      const ruleAllRes = runCli(sandboxRoot, ["rule", "--all"]);
      assert.equal(ruleAllRes.status, 0, ruleAllRes.stderr);
      assert.equal(
        ruleAllRes.stdout.includes("SPC001"),
        false,
        "harness rule --all must not contain SPC001"
      );
    });
  });
});

describe("TestChangelogForbiddenContract", () => {
  it("test_doctor_with_root_changelog_md_fails_with_dir001", () => {
    withInitializedSandbox("changelog-forbidden-default", (sandboxRoot) => {
      fs.writeFileSync(path.join(sandboxRoot, "CHANGELOG.md"), "# Changelog\n", "utf8");

      const doctorRes = runCli(sandboxRoot, ["doctor", "--json"]);
      assert.notEqual(doctorRes.status, 0, "harness doctor must fail when CHANGELOG.md exists");
      const report = JSON.parse(doctorRes.stdout);
      assert.equal(report.ok, false);
      assert.ok(
        report.diagnostics.some((d) => d.code === "DIR001" && d.file === "CHANGELOG.md"),
        `Expected DIR001 pointing to CHANGELOG.md, got: ${JSON.stringify(report.diagnostics)}`
      );
    });
  });

  it("test_doctor_with_changelog_md_in_root_allowlist_still_fails_with_dir001", () => {
    withInitializedSandbox("changelog-forbidden-allowlist", (sandboxRoot) => {
      fs.writeFileSync(path.join(sandboxRoot, "CHANGELOG.md"), "# Changelog\n", "utf8");
      fs.mkdirSync(path.join(sandboxRoot, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandboxRoot, ".agents", "harness.json"),
        JSON.stringify({ rootAllowlist: ["CHANGELOG.md"] }, null, 2),
        "utf8"
      );

      const doctorRes = runCli(sandboxRoot, ["doctor", "--json"]);
      assert.notEqual(
        doctorRes.status,
        0,
        "harness doctor must fail when CHANGELOG.md exists even if listed in rootAllowlist"
      );
      const report = JSON.parse(doctorRes.stdout);
      assert.equal(report.ok, false);
      assert.ok(
        report.diagnostics.some((d) => d.code === "DIR001" && d.file === "CHANGELOG.md"),
        `Expected DIR001 pointing to CHANGELOG.md even with rootAllowlist, got: ${JSON.stringify(report.diagnostics)}`
      );
    });
  });
});

describe("TestLeanDocsAndRemovedRulesContract", () => {
  it("test_har001_arc001_and_sync001_are_removed_from_rules_and_cli_help", () => {
    withInitializedSandbox("removed-rules-cli", (sandboxRoot) => {
      for (const removedCode of ["HAR001", "ARC001", "SYNC001"]) {
        const res = runCli(sandboxRoot, ["rule", removedCode]);
        assert.notEqual(
          res.status,
          0,
          `harness rule ${removedCode} must fail with non-zero exit code`
        );
      }

      const ruleAllRes = runCli(sandboxRoot, ["rule", "--all"]);
      assert.equal(ruleAllRes.status, 0, ruleAllRes.stderr);
      for (const removedCode of ["HAR001", "ARC001", "SYNC001"]) {
        assert.equal(
          ruleAllRes.stdout.includes(removedCode),
          false,
          `rule --all must not contain ${removedCode}`
        );
      }

      const helpRes = runCli(sandboxRoot, ["help"]);
      assert.equal(helpRes.status, 0, helpRes.stderr);
      for (const removedToken of ["HAR001", "ARC001", "SYNC001", "docs/README.md"]) {
        assert.equal(
          helpRes.stdout.includes(removedToken),
          false,
          `help output must not contain ${removedToken}`
        );
      }
      assert.equal(
        helpRes.stdout.includes("sync [--force]"),
        true,
        "help output must document sync [--force]"
      );
    });
  });

  it("test_doctor_permits_lean_four_docs_subdirs_without_shell_docs", () => {
    withInitializedSandbox("lean-docs-valid", (sandboxRoot) => {
      fs.writeFileSync(
        path.join(sandboxRoot, "docs", "adr", "0001-use-sqlite.md"),
        [
          "# ADR-0001: Use SQLite",
          "",
          "- Status: Accepted",
          "- Date: 2026-04-12",
          "",
          "## Context",
          "",
          "Need an embedded local database.",
          "",
          "## Decision",
          "",
          "Use SQLite for single-node storage.",
          "",
          "## Consequences",
          "",
          "Zero external database daemon required.",
          "",
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandboxRoot, "docs", "standards", "coding-style.md"),
        "# Coding Style\n\nKeep modules small.\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandboxRoot, "docs", "runbooks", "deploy.md"),
        "# Deploy Runbook\n\nRun smoke checks.\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandboxRoot, "docs", "reference", "spec.txt"),
        "vendor spec\n",
        "utf8"
      );
      fs.appendFileSync(
        path.join(sandboxRoot, "docs", "reference", "INDEX.md"),
        "| `spec.txt` | Vendor specification | Frozen |\n",
        "utf8"
      );
      fs.mkdirSync(path.join(sandboxRoot, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandboxRoot, ".agents", "harness.json"),
        JSON.stringify(
          {
            docs: {
              allowlist: {
                standards: ["coding-style.md"],
                runbooks: ["deploy.md"],
                reference: ["spec.txt"],
              },
            },
          },
          null,
          2
        ),
        "utf8"
      );

      const doctorRes = runCli(sandboxRoot, ["doctor", "--json"]);
      assert.equal(doctorRes.status, 0, doctorRes.stderr || doctorRes.stdout);
      const report = JSON.parse(doctorRes.stdout);
      assert.equal(report.ok, true);
      assert.deepEqual(report.diagnostics, []);
    });
  });

  it("test_doctor_with_docs_architecture_directory_fails_with_dir001", () => {
    withInitializedSandbox("lean-docs-reject-arch", (sandboxRoot) => {
      const archDir = path.join(sandboxRoot, "docs", "architecture");
      fs.mkdirSync(archDir, { recursive: true });
      fs.writeFileSync(path.join(archDir, "overview.md"), "# Overview\n", "utf8");

      const doctorRes = runCli(sandboxRoot, ["doctor", "--json"]);
      assert.notEqual(
        doctorRes.status,
        0,
        "harness doctor must fail when docs/architecture/ exists"
      );
      const report = JSON.parse(doctorRes.stdout);
      assert.equal(report.ok, false);
      assert.ok(
        report.diagnostics.some((d) => d.code === "DIR001" && d.file === "docs/architecture"),
        `Expected DIR001 pointing to docs/architecture, got: ${JSON.stringify(report.diagnostics)}`
      );
      assert.equal(
        report.diagnostics.some((d) => d.code === "ARC001" || d.code === "HAR001"),
        false,
        `ARC001/HAR001 must not be emitted, got: ${JSON.stringify(report.diagnostics)}`
      );
    });
  });

  it("test_doctor_with_docs_readme_file_fails_with_dir001", () => {
    withInitializedSandbox("lean-docs-reject-docs-readme", (sandboxRoot) => {
      fs.writeFileSync(path.join(sandboxRoot, "docs", "README.md"), "# Docs\n", "utf8");

      const doctorRes = runCli(sandboxRoot, ["doctor", "--json"]);
      assert.notEqual(doctorRes.status, 0, "harness doctor must fail when docs/README.md exists");
      const report = JSON.parse(doctorRes.stdout);
      assert.equal(report.ok, false);
      assert.ok(
        report.diagnostics.some((d) => d.code === "DIR001" && d.file === "docs/README.md"),
        `Expected DIR001 pointing to docs/README.md, got: ${JSON.stringify(report.diagnostics)}`
      );
    });
  });

  it("test_doctor_allows_legacy_root_projects_md_without_dir001", () => {
    withInitializedSandbox("lean-docs-allow-legacy-projects-md", (sandboxRoot) => {
      fs.writeFileSync(path.join(sandboxRoot, "PROJECTS.md"), "# Projects\n", "utf8");

      const doctorRes = runCli(sandboxRoot, ["doctor", "--json"]);
      assert.equal(
        doctorRes.status,
        0,
        `Legacy root PROJECTS.md must remain allowed by DIR001, got: ${doctorRes.stdout || doctorRes.stderr}`
      );
      const report = JSON.parse(doctorRes.stdout);
      assert.equal(report.ok, true);
      assert.deepEqual(report.diagnostics, []);
    });
  });
});

describe("TestPreCommitHookCleanEnvResolution", () => {
  function buildCleanCiEnv(tempRoot) {
    const emptyHome = path.join(tempRoot, "empty-home");
    const cleanBin = path.join(tempRoot, "clean-bin");
    fs.mkdirSync(emptyHome, { recursive: true });
    fs.mkdirSync(cleanBin, { recursive: true });

    const gitLookup = spawnSync("/bin/sh", ["-c", "command -v git"], {
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(gitLookup.status, 0, "git binary must be resolvable on host PATH");
    const gitBin = gitLookup.stdout.trim();

    fs.symlinkSync(process.execPath, path.join(cleanBin, "node"));
    fs.symlinkSync(gitBin, path.join(cleanBin, "git"));

    const cleanEnv = {
      HOME: emptyHome,
      PATH: `${cleanBin}:/usr/bin:/bin`,
      TMPDIR: os.tmpdir(),
    };

    const probe = spawnSync(
      "/bin/sh",
      ["-c", 'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"; command -v harness'],
      { env: cleanEnv, encoding: "utf8", timeout: 5000 }
    );
    assert.notEqual(
      probe.status,
      0,
      `Clean CI env must not have global harness on PATH, found: ${probe.stdout}`
    );

    return cleanEnv;
  }

  it("test_pre_commit_hook_blocks_protected_paths_without_global_harness_or_harness_bin", () => {
    fs.mkdirSync(path.join(REPO_ROOT, "work"), { recursive: true });
    const tempRoot = fs.mkdtempSync(path.join(REPO_ROOT, "work", "clean-ci-hook-"));
    const sandbox = path.join(tempRoot, "repo");
    fs.mkdirSync(sandbox, { recursive: true });

    try {
      const cleanEnv = buildCleanCiEnv(tempRoot);

      assert.equal(
        spawnSync("git", ["init", "-q"], {
          cwd: sandbox,
          env: cleanEnv,
          encoding: "utf8",
          timeout: 5000,
        }).status,
        0
      );
      assert.equal(
        spawnSync("git", ["config", "user.name", "Harness CI Test"], {
          cwd: sandbox,
          env: cleanEnv,
          encoding: "utf8",
          timeout: 5000,
        }).status,
        0
      );
      assert.equal(
        spawnSync("git", ["config", "user.email", "ci@example.com"], {
          cwd: sandbox,
          env: cleanEnv,
          encoding: "utf8",
          timeout: 5000,
        }).status,
        0
      );

      const initRes = runCli(sandbox, ["init"], { env: cleanEnv });
      assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);

      const preCommitPath = path.join(sandbox, ".git", "hooks", "pre-commit");
      const firstHookBytes = fs.readFileSync(preCommitPath, "utf8");
      assert.ok(
        firstHookBytes.includes(CLI_BIN),
        "Installed pre-commit hook must embed resolved CLI fallback path"
      );

      // Re-running hook install must be strictly idempotent
      const reinstallRes = runCli(sandbox, ["hook", "install", "--git"], { env: cleanEnv });
      assert.equal(reinstallRes.status, 0, reinstallRes.stderr + reinstallRes.stdout);
      assert.equal(
        fs.readFileSync(preCommitPath, "utf8"),
        firstHookBytes,
        "Reinstalling git hooks must be idempotent"
      );

      // Configure protectedPaths and stage a protected verifier file
      const verifierFile = path.join(sandbox, "tests", "verifiers", "baseline.js");
      fs.mkdirSync(path.dirname(verifierFile), { recursive: true });
      fs.writeFileSync(verifierFile, "export const ok = true;\n", "utf8");
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify({ protectedPaths: ["tests/verifiers/**"] }, null, 2) + "\n",
        "utf8"
      );
      assert.equal(
        spawnSync("git", ["add", "-A"], {
          cwd: sandbox,
          env: cleanEnv,
          encoding: "utf8",
          timeout: 5000,
        }).status,
        0
      );

      // Without HARNESS_BIN and without global harness on PATH, pre-commit must STILL block protectedPaths
      const blockedCommit = spawnSync("git", ["commit", "-m", "chore: blocked protected"], {
        cwd: sandbox,
        env: cleanEnv,
        encoding: "utf8",
        timeout: 15000,
      });
      assert.equal(
        blockedCommit.status,
        1,
        `pre-commit must block protectedPaths in clean env without global harness or HARNESS_BIN; stdout=${blockedCommit.stdout} stderr=${blockedCommit.stderr}`
      );
      assert.match(blockedCommit.stderr, /TST003/);

      // With HARNESS_ALLOW_PROTECTED=1, commit succeeds
      const allowedCommit = spawnSync("git", ["commit", "-m", "chore: allowed protected"], {
        cwd: sandbox,
        env: { ...cleanEnv, HARNESS_ALLOW_PROTECTED: "1" },
        encoding: "utf8",
        timeout: 15000,
      });
      assert.equal(
        allowedCommit.status,
        0,
        `pre-commit should pass with HARNESS_ALLOW_PROTECTED=1; stdout=${allowedCommit.stdout} stderr=${allowedCommit.stderr}`
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("test_pre_commit_hook_fails_closed_when_cli_cannot_be_resolved", () => {
    fs.mkdirSync(path.join(REPO_ROOT, "work"), { recursive: true });
    const tempRoot = fs.mkdtempSync(path.join(REPO_ROOT, "work", "clean-ci-failclosed-"));
    const sandbox = path.join(tempRoot, "repo");
    fs.mkdirSync(sandbox, { recursive: true });

    try {
      const cleanEnv = buildCleanCiEnv(tempRoot);

      assert.equal(
        spawnSync("git", ["init", "-q"], {
          cwd: sandbox,
          env: cleanEnv,
          encoding: "utf8",
          timeout: 5000,
        }).status,
        0
      );
      assert.equal(
        spawnSync("git", ["config", "user.name", "Harness CI Test"], {
          cwd: sandbox,
          env: cleanEnv,
          encoding: "utf8",
          timeout: 5000,
        }).status,
        0
      );
      assert.equal(
        spawnSync("git", ["config", "user.email", "ci@example.com"], {
          cwd: sandbox,
          env: cleanEnv,
          encoding: "utf8",
          timeout: 5000,
        }).status,
        0
      );

      const initRes = runCli(sandbox, ["init"], { env: cleanEnv });
      assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);

      // Simulate relocated/deleted installed CLI path while no HARNESS_BIN, no PATH harness, no ./bin/harness.js
      const preCommitPath = path.join(sandbox, ".git", "hooks", "pre-commit");
      const brokenHook = fs
        .readFileSync(preCommitPath, "utf8")
        .replaceAll(CLI_BIN, "/nonexistent/yoryon-harness/bin/harness.js");
      fs.writeFileSync(preCommitPath, brokenHook, { encoding: "utf8", mode: 0o755 });

      assert.equal(
        spawnSync("git", ["add", "-A"], {
          cwd: sandbox,
          env: cleanEnv,
          encoding: "utf8",
          timeout: 5000,
        }).status,
        0
      );

      const failClosedCommit = spawnSync("git", ["commit", "-m", "chore: fail closed check"], {
        cwd: sandbox,
        env: cleanEnv,
        encoding: "utf8",
        timeout: 15000,
      });
      assert.equal(
        failClosedCommit.status,
        1,
        `pre-commit must fail closed (exit 1) when CLI cannot be resolved; stdout=${failClosedCommit.stdout} stderr=${failClosedCommit.stderr}`
      );
      assert.match(
        failClosedCommit.stderr,
        /\[yoryon-harness\] pre-commit hook failed: harness CLI not found/
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

