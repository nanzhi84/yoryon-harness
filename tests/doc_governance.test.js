import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "bin", "harness.js");

function cleanEnvWithoutProtectedOverride() {
  const env = { ...process.env };
  delete env.HARNESS_ALLOW_PROTECTED;
  delete env.HARNESS_ALLOW_PROTECTED_CONFIG;
  delete env.HARNESS_ALLOW_PROTECTED_PATHS;
  delete env.HARNESS_ALLOW_PROTECTED_MATRICES;
  return env;
}

function runCli(cwd, args, options = {}) {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 15000,
    env: cleanEnvWithoutProtectedOverride(),
    ...options,
  });
  assert.equal(res.error, undefined, res.error ? String(res.error) : "");
  return res;
}

function runGit(cwd, args, options = {}) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 15000,
    env: cleanEnvWithoutProtectedOverride(),
    ...options,
  });
  assert.equal(res.error, undefined, res.error ? String(res.error) : "");
  return res;
}

function runDoctorJson(cwd, options = {}) {
  const res = runCli(cwd, ["doctor", "--json"], options);
  assert.ok(res.stdout.trim().length > 0, `Expected JSON stdout from doctor, stderr: ${res.stderr}`);
  return {
    status: res.status,
    stderr: res.stderr,
    report: JSON.parse(res.stdout),
  };
}

function withInitializedSandbox(prefix, fn) {
  fs.mkdirSync(path.join(REPO_ROOT, "work"), { recursive: true });
  const sandbox = fs.mkdtempSync(path.join(REPO_ROOT, "work", prefix));
  try {
    const initRes = runCli(sandbox, ["init"]);
    assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);
    fs.mkdirSync(path.join(sandbox, "docs", "standards"), { recursive: true });
    fn(sandbox);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

function withInitializedGitSandbox(prefix, fn) {
  withInitializedSandbox(prefix, (sandbox) => {
    assert.equal(runGit(sandbox, ["init", "-q"]).status, 0);
    assert.equal(runGit(sandbox, ["config", "user.name", "Harness Test"]).status, 0);
    assert.equal(runGit(sandbox, ["config", "user.email", "test@example.com"]).status, 0);
    fn(sandbox);
  });
}

function writeHarnessConfig(sandbox, configObj) {
  fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
  fs.writeFileSync(
    path.join(sandbox, ".agents", "harness.json"),
    `${JSON.stringify(configObj, null, 2)}\n`,
    "utf8"
  );
}

function writeReferenceIndex(sandbox, rows) {
  const lines = [
    "# Reference Index",
    "",
    "| 文件路径 | 来源链接 / 背景说明 | 备注 |",
    "| --- | --- | --- |",
    ...rows.map((r) => `| \`${r.file}\` | ${r.source} | ${r.note} |`),
    "",
  ];
  fs.writeFileSync(path.join(sandbox, "docs", "reference", "INDEX.md"), lines.join("\n"), "utf8");
}

function makeValidAdr(num, title, { status = "Accepted", date = "2026-04-12" } = {}) {
  return [
    `# ADR-${num}: ${title}`,
    "",
    `- **状态 (Status)**：${status}`,
    `- **日期 (Date)**：${date}`,
    "",
    "## 1. 背景与上下文 (Context)",
    "",
    "The system needs a clear, durable architectural baseline for this capability.",
    "",
    "## 2. 决策方案 (Decision)",
    "",
    "Adopt a single deterministic implementation with explicit boundary contracts.",
    "",
    "## 3. 影响与后果 (Consequences)",
    "",
    "Improves maintainability and predictability while constraining ad-hoc shortcuts.",
    "",
  ].join("\n");
}

describe("TestProtectedHarnessConfig", () => {
  it("test_non_git_and_pre_head_repo_skip_cfg002", () => {
    withInitializedSandbox("cfg002-nongit-", (sandbox) => {
      writeHarnessConfig(sandbox, { rootAllowlist: ["templates"] });

      const nonGitRes = runDoctorJson(sandbox);
      assert.equal(nonGitRes.status, 0, JSON.stringify(nonGitRes.report.diagnostics));
      assert.equal(nonGitRes.report.diagnostics.some((d) => d.code === "CFG002"), false);
    });

    withInitializedGitSandbox("cfg002-prehead-", (sandbox) => {
      writeHarnessConfig(sandbox, { rootAllowlist: ["templates"] });

      const preHeadRes = runDoctorJson(sandbox);
      assert.equal(preHeadRes.status, 0, JSON.stringify(preHeadRes.report.diagnostics));
      assert.equal(preHeadRes.report.diagnostics.some((d) => d.code === "CFG002"), false);
    });
  });

  it("test_creating_harness_config_after_head_fails_with_cfg002", () => {
    withInitializedGitSandbox("cfg002-create-", (sandbox) => {
      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(runGit(sandbox, ["commit", "-m", "chore: initial baseline"]).status, 0);

      // Untracked creation after HEAD
      writeHarnessConfig(sandbox, { rootAllowlist: ["templates"] });
      const untrackedRes = runDoctorJson(sandbox);
      assert.notEqual(untrackedRes.status, 0, "Untracked .agents/harness.json after HEAD must fail CFG002");
      const diag = untrackedRes.report.diagnostics.find(
        (d) => d.code === "CFG002" && d.file === ".agents/harness.json"
      );
      assert.ok(diag, `Expected CFG002 on .agents/harness.json, got: ${JSON.stringify(untrackedRes.report.diagnostics)}`);
      assert.match(diag.fix, /do not|not bypass/i);
      assert.match(diag.fix, /HARNESS_ALLOW_PROTECTED=1/);

      // Staged creation after HEAD
      assert.equal(runGit(sandbox, ["add", ".agents/harness.json"]).status, 0);
      const stagedRes = runDoctorJson(sandbox);
      assert.notEqual(stagedRes.status, 0, "Staged new .agents/harness.json after HEAD must fail CFG002");
      assert.ok(
        stagedRes.report.diagnostics.some(
          (d) => d.code === "CFG002" && d.file === ".agents/harness.json"
        ),
        `Expected CFG002 on staged creation, got: ${JSON.stringify(stagedRes.report.diagnostics)}`
      );
    });
  });

  it("test_modifying_committed_harness_config_fails_with_cfg002_and_forbids_self_bypass", () => {
    withInitializedGitSandbox("cfg002-edit-", (sandbox) => {
      writeHarnessConfig(sandbox, { docs: { allowlist: { standards: [] } } });
      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(runGit(sandbox, ["commit", "-m", "chore: baseline harness config"]).status, 0);

      const clean = runDoctorJson(sandbox);
      assert.equal(clean.status, 0, JSON.stringify(clean.report.diagnostics));

      // Unstaged edit
      writeHarnessConfig(sandbox, {
        docs: { allowlist: { standards: ["sneaky.md"] } },
      });
      const unstaged = runDoctorJson(sandbox);
      assert.notEqual(unstaged.status, 0, "Unstaged edit to .agents/harness.json must fail CFG002");
      const diag = unstaged.report.diagnostics.find(
        (d) => d.code === "CFG002" && d.file === ".agents/harness.json"
      );
      assert.ok(diag, `Expected CFG002 for unstaged edit, got: ${JSON.stringify(unstaged.report.diagnostics)}`);
      assert.match(diag.message, /do not|without human authorization/i);
      assert.match(diag.fix, /do not/i);
      assert.match(diag.fix, /HARNESS_ALLOW_PROTECTED=1/);
      assert.match(diag.fix, /user/i);

      // Staged edit
      assert.equal(runGit(sandbox, ["add", ".agents/harness.json"]).status, 0);
      const staged = runDoctorJson(sandbox);
      assert.notEqual(staged.status, 0, "Staged edit to .agents/harness.json must fail CFG002");
      assert.ok(
        staged.report.diagnostics.some(
          (d) => d.code === "CFG002" && d.file === ".agents/harness.json"
        ),
        `Expected CFG002 for staged edit, got: ${JSON.stringify(staged.report.diagnostics)}`
      );
    });
  });

  it("test_deleting_committed_harness_config_fails_with_cfg002", () => {
    withInitializedGitSandbox("cfg002-delete-", (sandbox) => {
      writeHarnessConfig(sandbox, { docs: { allowlist: { standards: [] } } });
      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(runGit(sandbox, ["commit", "-m", "chore: baseline harness config"]).status, 0);

      // Unstaged deletion
      fs.rmSync(path.join(sandbox, ".agents", "harness.json"), { force: true });
      const unstagedDel = runDoctorJson(sandbox);
      assert.notEqual(unstagedDel.status, 0, "Unstaged deletion of .agents/harness.json must fail CFG002");
      assert.ok(
        unstagedDel.report.diagnostics.some(
          (d) => d.code === "CFG002" && d.file === ".agents/harness.json"
        ),
        `Expected CFG002 for unstaged delete, got: ${JSON.stringify(unstagedDel.report.diagnostics)}`
      );

      // Staged deletion
      assert.equal(runGit(sandbox, ["rm", "-q", ".agents/harness.json"]).status, 0);
      const stagedDel = runDoctorJson(sandbox);
      assert.notEqual(stagedDel.status, 0, "Staged deletion of .agents/harness.json must fail CFG002");
      assert.ok(
        stagedDel.report.diagnostics.some(
          (d) => d.code === "CFG002" && d.file === ".agents/harness.json"
        ),
        `Expected CFG002 for staged delete, got: ${JSON.stringify(stagedDel.report.diagnostics)}`
      );
    });
  });

  it("test_allow_protected_env_permits_harness_config_change", () => {
    withInitializedGitSandbox("cfg002-override-", (sandbox) => {
      writeHarnessConfig(sandbox, { docs: { allowlist: { standards: [] } } });
      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(runGit(sandbox, ["commit", "-m", "chore: baseline harness config"]).status, 0);

      writeHarnessConfig(sandbox, {
        docs: { allowlist: { standards: ["api-contract.md"] } },
      });

      const withProtected = runDoctorJson(sandbox, {
        env: { ...cleanEnvWithoutProtectedOverride(), HARNESS_ALLOW_PROTECTED: "1" },
      });
      assert.equal(withProtected.status, 0, JSON.stringify(withProtected.report.diagnostics));
      assert.equal(withProtected.report.diagnostics.some((d) => d.code === "CFG002"), false);

      const withConfigEnv = runDoctorJson(sandbox, {
        env: { ...cleanEnvWithoutProtectedOverride(), HARNESS_ALLOW_PROTECTED_CONFIG: "1" },
      });
      assert.equal(withConfigEnv.status, 0, JSON.stringify(withConfigEnv.report.diagnostics));
      assert.equal(withConfigEnv.report.diagnostics.some((d) => d.code === "CFG002"), false);
    });
  });
});

describe("TestDocsAllowlistGovernance", () => {
  it("test_unlisted_files_in_standards_runbooks_reference_fail_with_doc001", () => {
    withInitializedSandbox("doc001-deny-", (sandbox) => {
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "ui-design-system.md"),
        "# UI Design System\n\nDesign tokens.\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "runbooks", "build-and-verify.md"),
        "# Build and Verify\n\nSteps.\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "reference", "rfc-9110.md"),
        "# HTTP Semantics\n\nFrozen RFC.\n",
        "utf8"
      );
      writeReferenceIndex(sandbox, [
        { file: "rfc-9110.md", source: "IETF RFC 9110", note: "Frozen" },
      ]);

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "Unlisted files in governed doc slots must fail DOC001");
      const doc001Files = res.report.diagnostics
        .filter((d) => d.code === "DOC001")
        .map((d) => d.file)
        .sort();
      assert.deepEqual(doc001Files, [
        "docs/reference/rfc-9110.md",
        "docs/runbooks/build-and-verify.md",
        "docs/standards/ui-design-system.md",
      ]);
      for (const diag of res.report.diagnostics.filter((d) => d.code === "DOC001")) {
        assert.match(diag.fix, /do not/i);
        assert.match(diag.fix, /\.agents\/harness\.json/);
      }
    });
  });

  it("test_exact_and_glob_allowlist_patterns_pass_doc001", () => {
    withInitializedSandbox("doc001-allow-", (sandbox) => {
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "ui-design-system.md"),
        "# UI Design System\n\nCore tokens.\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "api-contract.md"),
        "# API Contract\n\nStable interface.\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "runbooks", "build-and-verify.md"),
        "# Build and Verify\n\nRun checks.\n",
        "utf8"
      );
      fs.mkdirSync(path.join(sandbox, "docs", "reference", "vendor"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, "docs", "reference", "vendor", "rfc-9110.md"),
        "# RFC 9110\n\nHTTP semantics.\n",
        "utf8"
      );
      writeReferenceIndex(sandbox, [
        { file: "vendor/rfc-9110.md", source: "IETF RFC 9110", note: "Frozen" },
      ]);

      writeHarnessConfig(sandbox, {
        docs: {
          allowlist: {
            standards: ["./ui-design-system.md", "docs/standards/api-contract.md"],
            runbooks: ["*.md"],
            reference: ["vendor/**"],
          },
        },
      });

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.diagnostics.some((d) => d.code === "DOC001"), false);
    });
  });

  it("test_harness_ignore_comment_cannot_bypass_doc001", () => {
    withInitializedSandbox("doc001-nobypass-", (sandbox) => {
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "unapproved-guide.md"),
        [
          "<!-- harness-ignore DOC001: trying to bypass allowlist without approval -->",
          "# Unapproved Guide",
          "",
          "Content.",
          "",
        ].join("\n"),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "DOC001 must not be suppressible via harness-ignore");
      assert.ok(
        res.report.diagnostics.some(
          (d) => d.code === "DOC001" && d.file === "docs/standards/unapproved-guide.md"
        ),
        `Expected DOC001 even with harness-ignore comment, got: ${JSON.stringify(res.report.diagnostics)}`
      );
    });
  });

  it("test_index_gitkeep_and_adr_are_exempt_from_doc001", () => {
    withInitializedSandbox("doc001-exempt-", (sandbox) => {
      fs.writeFileSync(path.join(sandbox, "docs", "standards", ".gitkeep"), "", "utf8");
      fs.writeFileSync(path.join(sandbox, "docs", "runbooks", ".gitkeep"), "", "utf8");
      fs.writeFileSync(
        path.join(sandbox, "docs", "adr", "0001-adopt-esm.md"),
        makeValidAdr("0001", "Adopt ESM"),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.diagnostics.some((d) => d.code === "DOC001"), false);
    });
  });
});

describe("TestAntiProcessDocuments", () => {
  it("test_forbidden_process_version_dated_and_supplement_filenames_fail_with_doc002", () => {
    const blockedCases = [
      { slot: "standards", file: "ui-design-system-supplement.md" },
      { slot: "standards", file: "schema-v14-delta.md" },
      { slot: "standards", file: "schema-v14-overview.md" },
      { slot: "runbooks", file: "stage2-rollout.md" },
      { slot: "runbooks", file: "2026-11-05-sync.md" },
      { slot: "standards", file: "session-retrospective.md" },
      { slot: "runbooks", file: "workflow-acceptance.md" },
    ];

    for (const { slot, file } of blockedCases) {
      withInitializedSandbox("doc002-name-", (sandbox) => {
        fs.writeFileSync(
          path.join(sandbox, "docs", slot, file),
          "# Architecture Baseline\n\nDetails.\n",
          "utf8"
        );
        writeHarnessConfig(sandbox, {
          docs: {
            allowlist: {
              [slot]: [file],
            },
          },
        });

        const res = runDoctorJson(sandbox);
        assert.notEqual(res.status, 0, `Forbidden filename '${file}' in docs/${slot}/ must fail DOC002`);
        assert.ok(
          res.report.diagnostics.some(
            (d) => d.code === "DOC002" && d.file === `docs/${slot}/${file}`
          ),
          `Expected DOC002 for docs/${slot}/${file}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
        assert.equal(
          res.report.diagnostics.some((d) => d.code === "DOC001"),
          false,
          `Allowlisted file '${file}' should not emit DOC001`
        );
      });
    }
  });

  it("test_forbidden_h1_supplement_heading_fails_with_doc002", () => {
    withInitializedSandbox("doc002-h1-", (sandbox) => {
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "extra-rules.md"),
        "# 增补规范\n\nAdditional clauses.\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "clean-code-fence.md"),
        [
          "# Core Standard",
          "",
          "```markdown",
          "# 增补规范",
          "```",
          "",
        ].join("\n"),
        "utf8"
      );
      writeHarnessConfig(sandbox, {
        docs: {
          allowlist: {
            standards: ["extra-rules.md", "clean-code-fence.md"],
          },
        },
      });

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "H1 '增补规范' must fail DOC002");
      assert.ok(
        res.report.diagnostics.some(
          (d) => d.code === "DOC002" && d.file === "docs/standards/extra-rules.md"
        ),
        `Expected DOC002 on extra-rules.md, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(
        res.report.diagnostics.some(
          (d) => d.code === "DOC002" && d.file === "docs/standards/clean-code-fence.md"
        ),
        false,
        "Fenced '# 增补规范' example must not trigger DOC002"
      );
    });
  });

  it("test_legitimate_docs_and_binary_assets_pass_doc002", () => {
    withInitializedSandbox("doc002-allow-", (sandbox) => {
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "ui-design-system.md"),
        "# UI Design System\n\nTypography and spacing.\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "api-contract.md"),
        "# API Contract\n\nPublic endpoints.\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "runbooks", "build-and-verify.md"),
        "# Build and Verify\n\nLocal build steps.\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "reference", "logo.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>\n',
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "reference", "benchmark.csv"),
        "metric,value\nlatency_ms,12\n",
        "utf8"
      );
      writeReferenceIndex(sandbox, [
        { file: "logo.svg", source: "Brand asset", note: "Static" },
        { file: "benchmark.csv", source: "Baseline dataset", note: "Static" },
      ]);
      writeHarnessConfig(sandbox, {
        docs: {
          allowlist: {
            standards: ["ui-design-system.md", "api-contract.md"],
            runbooks: ["build-and-verify.md"],
            reference: ["logo.svg", "benchmark.csv"],
          },
        },
      });

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.diagnostics.some((d) => d.code === "DOC002"), false);
    });
  });

  it("test_reasoned_harness_ignore_suppresses_doc002", () => {
    withInitializedSandbox("doc002-ignore-", (sandbox) => {
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "legacy-supplement.md"),
        [
          "<!-- harness-ignore DOC002: historical published standard filename retained for external links -->",
          "# 增补规范",
          "",
          "Retained under explicit exception.",
          "",
        ].join("\n"),
        "utf8"
      );
      writeHarnessConfig(sandbox, {
        docs: {
          allowlist: {
            standards: ["legacy-supplement.md"],
          },
        },
      });

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.diagnostics.some((d) => d.code === "DOC002"), false);
    });
  });
});

describe("TestDocsBudgetEnforcement", () => {
  it("test_budgets_are_optional_when_omitted_from_config", () => {
    withInitializedSandbox("doc003-optional-", (sandbox) => {
      const longDoc = [
        "# Observability Architecture",
        "",
        ...Array.from({ length: 120 }, (_, i) => `- Metric invariant ${i + 1}`),
        "",
      ].join("\n");
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "observability-architecture.md"),
        longDoc,
        "utf8"
      );
      writeHarnessConfig(sandbox, {
        docs: {
          allowlist: {
            standards: ["observability-architecture.md"],
          },
        },
      });

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.diagnostics.some((d) => d.code === "DOC003"), false);
    });
  });

  it("test_max_files_budget_enforced_per_slot_including_adr", () => {
    withInitializedSandbox("doc003-maxfiles-", (sandbox) => {
      fs.writeFileSync(
        path.join(sandbox, "docs", "adr", "0001-use-sqlite.md"),
        makeValidAdr("0001", "Use SQLite"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "adr", "superseded", "0000-legacy-store.md"),
        [
          makeValidAdr("0000", "Legacy Store", {
            status: "Superseded by [ADR-0001](../0001-use-sqlite.md)",
          }),
          "## 失效说明",
          "",
          "Replaced by SQLite.",
          "",
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "api-contract.md"),
        "# API Contract\n\nCore rules.\n",
        "utf8"
      );
      writeHarnessConfig(sandbox, {
        docs: {
          allowlist: {
            standards: ["api-contract.md", "security-baseline.md"],
          },
          budgets: {
            adr: { maxFiles: 1 },
            standards: { maxFiles: 1 },
          },
        },
      });

      // Exactly at budget (TEMPLATE.md and superseded/ must not count against active adr maxFiles)
      const within = runDoctorJson(sandbox);
      assert.equal(within.status, 0, JSON.stringify(within.report.diagnostics));
      assert.equal(within.report.diagnostics.some((d) => d.code === "DOC003"), false);

      // Exceed both adr and standards maxFiles
      fs.writeFileSync(
        path.join(sandbox, "docs", "adr", "0002-use-http2.md"),
        makeValidAdr("0002", "Use HTTP2"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "security-baseline.md"),
        "# Security Baseline\n\nAuth rules.\n",
        "utf8"
      );

      const exceeded = runDoctorJson(sandbox);
      assert.notEqual(exceeded.status, 0, "Exceeding maxFiles must fail DOC003");
      const doc003Files = exceeded.report.diagnostics
        .filter((d) => d.code === "DOC003")
        .map((d) => d.file)
        .sort();
      assert.deepEqual(doc003Files, ["docs/adr", "docs/standards"]);
    });
  });

  it("test_max_lines_and_max_bytes_budgets_enforced_per_file", () => {
    withInitializedSandbox("doc003-lines-bytes-", (sandbox) => {
      fs.writeFileSync(
        path.join(sandbox, "docs", "runbooks", "build-and-verify.md"),
        ["# Build", "a", "b", "c", "d", "e", "f", ""].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "api-contract.md"),
        `# API Contract\n${"x".repeat(200)}\n`,
        "utf8"
      );
      // Binary asset with NUL bytes must skip maxLines without error while obeying maxBytes
      const binBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.alloc(40, 0x0a)]);
      fs.writeFileSync(path.join(sandbox, "docs", "reference", "fixture.bin"), binBuf);
      writeReferenceIndex(sandbox, [
        { file: "fixture.bin", source: "Synthetic binary fixture", note: "Binary" },
      ]);
      writeHarnessConfig(sandbox, {
        docs: {
          allowlist: {
            runbooks: ["build-and-verify.md"],
            standards: ["api-contract.md"],
            reference: ["fixture.bin"],
          },
          budgets: {
            runbooks: { maxLines: 5, maxBytes: 500 },
            standards: { maxLines: 10, maxBytes: 100 },
            reference: { maxLines: 2, maxBytes: 100 },
          },
        },
      });

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "Exceeding maxLines/maxBytes must fail DOC003");
      assert.ok(
        res.report.diagnostics.some(
          (d) =>
            d.code === "DOC003" &&
            d.file === "docs/runbooks/build-and-verify.md" &&
            d.message.includes("maxLines")
        ),
        `Expected maxLines DOC003 on build-and-verify.md, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.ok(
        res.report.diagnostics.some(
          (d) =>
            d.code === "DOC003" &&
            d.file === "docs/standards/api-contract.md" &&
            d.message.includes("maxBytes")
        ),
        `Expected maxBytes DOC003 on api-contract.md, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(
        res.report.diagnostics.some(
          (d) => d.code === "DOC003" && d.file === "docs/reference/fixture.bin"
        ),
        false,
        "Binary file containing NUL bytes must skip maxLines check"
      );
    });
  });

  it("test_invalid_docs_config_types_and_keys_fail_with_cfg001", () => {
    const invalidDocsConfigs = [
      { label: "non-object docs", data: { docs: [] } },
      { label: "unknown key under docs", data: { docs: { extra: {} } } },
      { label: "unknown allowlist slot", data: { docs: { allowlist: { adr: ["0001.md"] } } } },
      { label: "non-array allowlist slot", data: { docs: { allowlist: { standards: "a.md" } } } },
      { label: "non-string item in allowlist", data: { docs: { allowlist: { runbooks: [123] } } } },
      { label: "unknown budget slot", data: { docs: { budgets: { misc: { maxFiles: 1 } } } } },
      {
        label: "unknown budget metric",
        data: { docs: { budgets: { standards: { maxChars: 1000 } } } },
      },
      {
        label: "negative maxFiles",
        data: { docs: { budgets: { standards: { maxFiles: -1 } } } },
      },
      {
        label: "fractional maxLines",
        data: { docs: { budgets: { runbooks: { maxLines: 12.5 } } } },
      },
      {
        label: "string maxBytes",
        data: { docs: { budgets: { reference: { maxBytes: "1024" } } } },
      },
    ];

    for (const { label, data } of invalidDocsConfigs) {
      withInitializedSandbox("doc-cfg001-", (sandbox) => {
        writeHarnessConfig(sandbox, data);
        const res = runDoctorJson(sandbox);
        assert.notEqual(res.status, 0, `Invalid docs config (${label}) must fail doctor`);
        assert.ok(
          res.report.diagnostics.some((d) => d.code === "CFG001"),
          `Expected CFG001 for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }
  });
});

describe("TestAdrTemplateCompliance", () => {
  it("test_valid_bilingual_and_english_adrs_pass_adr003", () => {
    withInitializedSandbox("adr003-valid-", (sandbox) => {
      fs.writeFileSync(
        path.join(sandbox, "docs", "adr", "0001-bilingual-baseline.md"),
        makeValidAdr("0001", "Bilingual Baseline"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "adr", "0002-english-baseline.md"),
        [
          "# ADR-0002: English Baseline",
          "",
          "- Status: Accepted",
          "- Date: 2026-04-12",
          "",
          "## Context",
          "",
          "We need deterministic builds.",
          "",
          "## Decision",
          "",
          "Pin toolchain versions.",
          "",
          "## Consequences",
          "",
          "Reproducible CI across machines.",
          "",
        ].join("\n"),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.diagnostics.some((d) => d.code === "ADR003"), false);
    });
  });

  it("test_adr_template_file_is_exempt_from_adr001_and_adr003", () => {
    withInitializedSandbox("adr003-template-", (sandbox) => {
      const templatePath = path.join(sandbox, "docs", "adr", "TEMPLATE.md");
      if (!fs.existsSync(templatePath)) {
        fs.writeFileSync(
          templatePath,
          [
            "# ADR-NNNN: <Decision Title>",
            "",
            "- **状态 (Status)**：Accepted",
            "- **日期 (Date)**：YYYY-MM-DD",
            "",
            "## 1. 背景与上下文 (Context)",
            "",
            "<!-- 描述背景 -->",
            "",
            "## 2. 决策方案 (Decision)",
            "",
            "<!-- 描述决策 -->",
            "",
            "## 3. 影响与后果 (Consequences)",
            "",
            "<!-- 描述影响 -->",
            "",
          ].join("\n"),
          "utf8"
        );
      }

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(
        res.report.diagnostics.some((d) => d.code === "ADR001" || d.code === "ADR003"),
        false
      );
    });
  });

  it("test_adr_missing_heading_metadata_or_sections_fails_with_adr003", () => {
    const invalidAdrs = [
      {
        label: "wrong H1 prefix",
        file: "0001-wrong-prefix.md",
        content: makeValidAdr("9999", "Wrong Prefix"),
      },
      {
        label: "placeholder YYYY-MM-DD date",
        file: "0001-placeholder-date.md",
        content: makeValidAdr("0001", "Placeholder Date", { date: "YYYY-MM-DD" }),
      },
      {
        label: "missing Status metadata",
        file: "0001-missing-status.md",
        content: [
          "# ADR-0001: Missing Status",
          "",
          "- Date: 2026-04-12",
          "",
          "## Context",
          "Context text.",
          "## Decision",
          "Decision text.",
          "## Consequences",
          "Consequences text.",
          "",
        ].join("\n"),
      },
      {
        label: "empty Decision section with HTML comment only",
        file: "0001-empty-decision.md",
        content: [
          "# ADR-0001: Empty Decision",
          "",
          "- Status: Accepted",
          "- Date: 2026-04-12",
          "",
          "## 1. 背景与上下文 (Context)",
          "",
          "Background info.",
          "",
          "## 2. 决策方案 (Decision)",
          "",
          "<!-- fill me in -->",
          "",
          "## 3. 影响与后果 (Consequences)",
          "",
          "Consequences info.",
          "",
        ].join("\n"),
      },
      {
        label: "missing Consequences section",
        file: "0001-missing-consequences.md",
        content: [
          "# ADR-0001: Missing Consequences",
          "",
          "- Status: Accepted",
          "- Date: 2026-04-12",
          "",
          "## Context",
          "Context text.",
          "## Decision",
          "Decision text.",
          "",
        ].join("\n"),
      },
      {
        label: "structure only inside fenced code block",
        file: "0001-fenced-only.md",
        content: [
          "```markdown",
          makeValidAdr("0001", "Fenced Only"),
          "```",
          "",
        ].join("\n"),
      },
    ];

    for (const { label, file, content } of invalidAdrs) {
      withInitializedSandbox("adr003-invalid-", (sandbox) => {
        fs.writeFileSync(path.join(sandbox, "docs", "adr", file), content, "utf8");
        const res = runDoctorJson(sandbox);
        assert.notEqual(res.status, 0, `Invalid ADR (${label}) must fail ADR003`);
        assert.ok(
          res.report.diagnostics.some(
            (d) => d.code === "ADR003" && d.file === `docs/adr/${file}`
          ),
          `Expected ADR003 for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }
  });

  it("test_reasoned_harness_ignore_suppresses_adr003", () => {
    withInitializedSandbox("adr003-ignore-", (sandbox) => {
      fs.writeFileSync(
        path.join(sandbox, "docs", "adr", "0001-legacy-record.md"),
        [
          "<!-- harness-ignore ADR003: imported historical decision before template adoption -->",
          "# Legacy Record",
          "",
          "Short historical note.",
          "",
        ].join("\n"),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.diagnostics.some((d) => d.code === "ADR003"), false);
    });
  });
});

describe("TestReferenceAndStandardsMutability", () => {
  it("test_editing_committed_reference_file_fails_ref002_without_suggesting_supplements", () => {
    withInitializedGitSandbox("ref002-no-supp-", (sandbox) => {
      const refFile = path.join(sandbox, "docs", "reference", "rfc-9110.md");
      fs.writeFileSync(refFile, "# HTTP Semantics\n\nFrozen external specification.\n", "utf8");
      writeReferenceIndex(sandbox, [
        { file: "rfc-9110.md", source: "IETF RFC 9110", note: "Frozen" },
      ]);
      writeHarnessConfig(sandbox, {
        docs: {
          allowlist: {
            reference: ["rfc-9110.md"],
          },
        },
      });
      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(runGit(sandbox, ["commit", "-m", "chore: freeze external reference"]).status, 0);

      fs.writeFileSync(refFile, "# HTTP Semantics\n\nEdited in place.\n", "utf8");
      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "Editing committed docs/reference/ file must fail REF002");
      const refDiag = res.report.diagnostics.find(
        (d) => d.code === "REF002" && d.file === "docs/reference/rfc-9110.md"
      );
      assert.ok(refDiag, `Expected REF002 on rfc-9110.md, got: ${JSON.stringify(res.report.diagnostics)}`);
      assert.doesNotMatch(
        `${refDiag.message}\n${refDiag.fix}`,
        /supplement/i,
        "REF002 must not instruct adding supplement files"
      );
      assert.match(refDiag.fix, /docs\/standards\//);
    });
  });

  it("test_editing_committed_standards_file_in_place_passes_doctor", () => {
    withInitializedGitSandbox("standards-inplace-", (sandbox) => {
      const stdFile = path.join(sandbox, "docs", "standards", "ui-design-system.md");
      fs.writeFileSync(stdFile, "# UI Design System\n\nInitial spacing tokens.\n", "utf8");
      writeHarnessConfig(sandbox, {
        docs: {
          allowlist: {
            standards: ["ui-design-system.md"],
          },
        },
      });
      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(runGit(sandbox, ["commit", "-m", "chore: baseline UI design standard"]).status, 0);

      // Unstaged in-place edit to living standard in docs/standards/
      fs.writeFileSync(stdFile, "# UI Design System\n\nUpdated spacing tokens in place.\n", "utf8");
      const unstaged = runDoctorJson(sandbox);
      assert.equal(unstaged.status, 0, JSON.stringify(unstaged.report.diagnostics));
      assert.equal(unstaged.report.diagnostics.some((d) => d.code === "REF002"), false);

      // Staged in-place edit to living standard in docs/standards/
      assert.equal(runGit(sandbox, ["add", "docs/standards/ui-design-system.md"]).status, 0);
      const staged = runDoctorJson(sandbox);
      assert.equal(staged.status, 0, JSON.stringify(staged.report.diagnostics));
      assert.equal(staged.report.diagnostics.some((d) => d.code === "REF002"), false);
    });
  });

  it("test_rule_cli_exposes_all_doc_governance_rules_and_updated_ref002", () => {
    for (const code of ["CFG002", "ADR003", "DOC001", "DOC002", "DOC003", "DIR001", "REF002"]) {
      const res = runCli(REPO_ROOT, ["rule", code]);
      assert.equal(res.status, 0, `harness rule ${code} must exit 0, stderr: ${res.stderr}`);
      assert.match(res.stdout, new RegExp(`# ${code}:`));
    }

    const dirRule = runCli(REPO_ROOT, ["rule", "DIR001"]);
    assert.match(dirRule.stdout, /standards\//);

    const refRule = runCli(REPO_ROOT, ["rule", "REF002"]);
    assert.doesNotMatch(refRule.stdout, /supplement/i);
    assert.match(refRule.stdout, /docs\/standards\//);

    const cfgRule = runCli(REPO_ROOT, ["rule", "CFG002"]);
    assert.match(cfgRule.stdout, /do not/i);
    assert.match(cfgRule.stdout, /HARNESS_ALLOW_PROTECTED=1/);
  });
});
