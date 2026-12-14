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

describe("TestHarnessConfigValidation", () => {
  it("test_malformed_json_config_fails_doctor_with_cfg001", () => {
    withInitializedSandbox("cfg001-malformed-", (sandbox) => {
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(path.join(sandbox, ".agents", "harness.json"), '{ "rootAllowlist": [', "utf8");

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "Malformed .agents/harness.json must fail doctor");
      assert.equal(res.report.ok, false);
      assert.ok(
        res.report.diagnostics.some(
          (d) => d.code === "CFG001" && d.file === ".agents/harness.json"
        ),
        `Expected CFG001 on .agents/harness.json, got: ${JSON.stringify(res.report.diagnostics)}`
      );
    });
  });

  it("test_unknown_top_level_config_key_fails_doctor_with_cfg001", () => {
    withInitializedSandbox("cfg001-unknown-key-", (sandbox) => {
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify({ rootAllowList: ["templates"] }, null, 2),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "Unknown top-level key rootAllowList must fail doctor");
      assert.equal(res.report.ok, false);
      assert.ok(
        res.report.diagnostics.some(
          (d) => d.code === "CFG001" && (d.message || "").includes("rootAllowList")
        ),
        `Expected CFG001 mentioning rootAllowList, got: ${JSON.stringify(res.report.diagnostics)}`
      );
    });
  });

  it("test_invalid_config_field_types_fail_doctor_with_cfg001", () => {
    const invalidConfigs = [
      { label: "rootAllowlist string", data: { rootAllowlist: "foo" } },
      { label: "negative worktreeCooldownMs", data: { worktreeCooldownMs: -1 } },
      { label: "string worktreeCooldownMs", data: { worktreeCooldownMs: "5000" } },
      { label: "protectedPaths string", data: { protectedPaths: "AGENTS.md" } },
    ];

    for (const { label, data } of invalidConfigs) {
      withInitializedSandbox("cfg001-bad-type-", (sandbox) => {
        fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
        fs.writeFileSync(
          path.join(sandbox, ".agents", "harness.json"),
          JSON.stringify(data, null, 2),
          "utf8"
        );

        const res = runDoctorJson(sandbox);
        assert.notEqual(res.status, 0, `Config with ${label} must fail doctor`);
        assert.equal(res.report.ok, false);
        assert.ok(
          res.report.diagnostics.some((d) => d.code === "CFG001"),
          `Expected CFG001 for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }
  });

  it("test_invalid_regexp_in_cleanliness_config_fails_doctor_with_cfg001", () => {
    withInitializedSandbox("cfg001-bad-regex-", (sandbox) => {
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            architecture: {
              coreCleanliness: [
                {
                  paths: ["bin/harness.js"],
                  forbiddenPatterns: ["[unclosed-group"],
                },
              ],
            },
          },
          null,
          2
        ),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "Invalid RegExp in coreCleanliness must fail doctor");
      assert.equal(res.report.ok, false);
      assert.ok(
        res.report.diagnostics.some((d) => d.code === "CFG001"),
        `Expected CFG001 for invalid RegExp, got: ${JSON.stringify(res.report.diagnostics)}`
      );
    });
  });

  it("test_valid_config_with_all_documented_keys_passes_cfg001", () => {
    withInitializedSandbox("cfg001-valid-", (sandbox) => {
      fs.writeFileSync(path.join(sandbox, "docs", "runbooks", "matrix.csv"), "id,status\n1,ok\n", "utf8");
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            rootAllowlist: ["templates"],
            docs: {
              allowlist: {
                runbooks: ["matrix.csv"],
              },
              budgets: {
                standards: { maxFiles: 10 },
              },
            },
            protectedPaths: ["tests/verifiers/**"],
            protectedMatrices: [
              {
                path: "docs/runbooks/matrix.csv",
                immutableColumns: ["id"],
              },
            ],
            worktreeSharedPaths: ["tests/fixtures"],
            architecture: {
              layers: [
                { name: "leaf", path: "src/leaf.js", allowImportsFrom: [] },
              ],
              coreCleanliness: [
                { paths: ["bin/harness.js"], forbiddenPatterns: ["node:fs"] },
              ],
            },
            worktreeAgents: [
              {
                agent: "custom-agent",
                worktreeContainers: ["{repoRoot}/work/wt/{repo}"],
                projectRegistryDirs: ["{repoRoot}/work/reg"],
              },
            ],
            worktreeContainers: ["{repoRoot}/work/custom-wt/{repo}"],
            projectRegistryDirs: ["{repoRoot}/work/custom-reg"],
            worktreeCooldownMs: 30000,
          },
          null,
          2
        ),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.equal(
        res.status,
        0,
        `Valid config with all documented keys must pass doctor, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(res.report.ok, true);
      assert.equal(res.report.diagnostics.some((d) => d.code === "CFG001"), false);
    });
  });
});

describe("TestReferenceImmutability", () => {
  it("test_modifying_committed_reference_file_unstaged_and_staged_fails_with_ref002", () => {
    withInitializedGitSandbox("ref002-edit-", (sandbox) => {
      const refFile = path.join(sandbox, "docs", "reference", "vendor-spec.md");
      fs.writeFileSync(refFile, "# Vendor Spec\n\nFrozen baseline.\n", "utf8");
      fs.appendFileSync(
        path.join(sandbox, "docs", "reference", "INDEX.md"),
        "| `vendor-spec.md` | External vendor spec | Frozen |\n",
        "utf8"
      );
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify({ docs: { allowlist: { reference: ["vendor-spec.md"] } } }, null, 2),
        "utf8"
      );

      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(
        runGit(sandbox, ["commit", "-m", "chore: freeze vendor spec"], {
          env: { ...cleanEnvWithoutProtectedOverride(), HARNESS_ALLOW_PROTECTED: "1" },
        }).status,
        0
      );

      const clean = runDoctorJson(sandbox);
      assert.equal(clean.status, 0, JSON.stringify(clean.report.diagnostics));

      // Unstaged in-place edit to committed docs/reference/ file
      fs.writeFileSync(refFile, "# Vendor Spec\n\nTampered in place.\n", "utf8");
      const unstaged = runDoctorJson(sandbox);
      assert.notEqual(unstaged.status, 0, "Unstaged edit to committed reference file must fail doctor");
      assert.ok(
        unstaged.report.diagnostics.some(
          (d) => d.code === "REF002" && d.file === "docs/reference/vendor-spec.md"
        ),
        `Expected REF002 for unstaged reference edit, got: ${JSON.stringify(unstaged.report.diagnostics)}`
      );

      // Staged in-place edit to committed docs/reference/ file
      assert.equal(runGit(sandbox, ["add", "docs/reference/vendor-spec.md"]).status, 0);
      const staged = runDoctorJson(sandbox);
      assert.notEqual(staged.status, 0, "Staged edit to committed reference file must fail doctor");
      assert.ok(
        staged.report.diagnostics.some(
          (d) => d.code === "REF002" && d.file === "docs/reference/vendor-spec.md"
        ),
        `Expected REF002 for staged reference edit, got: ${JSON.stringify(staged.report.diagnostics)}`
      );
    });
  });

  it("test_adding_new_reference_file_and_updating_index_passes_ref002", () => {
    withInitializedGitSandbox("ref002-add-new-", (sandbox) => {
      fs.writeFileSync(
        path.join(sandbox, "docs", "reference", "vendor-auth-spec.md"),
        "# Vendor Auth Spec\n",
        "utf8"
      );
      fs.appendFileSync(
        path.join(sandbox, "docs", "reference", "INDEX.md"),
        "| `vendor-auth-spec.md` | External vendor auth spec | Frozen |\n",
        "utf8"
      );
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            docs: {
              allowlist: {
                reference: ["vendor-auth-spec.md", "vendor-billing-spec.md"],
              },
            },
          },
          null,
          2
        ),
        "utf8"
      );
      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(
        runGit(sandbox, ["commit", "-m", "chore: baseline"], {
          env: { ...cleanEnvWithoutProtectedOverride(), HARNESS_ALLOW_PROTECTED: "1" },
        }).status,
        0
      );

      // Add a new allowlisted external reference file and update INDEX.md
      fs.writeFileSync(
        path.join(sandbox, "docs", "reference", "vendor-billing-spec.md"),
        "# Vendor Billing Spec\n",
        "utf8"
      );
      fs.appendFileSync(
        path.join(sandbox, "docs", "reference", "INDEX.md"),
        "| `vendor-billing-spec.md` | External vendor billing spec | Frozen |\n",
        "utf8"
      );

      const unstagedAdd = runDoctorJson(sandbox);
      assert.equal(
        unstagedAdd.status,
        0,
        `Adding a new reference file and updating INDEX.md must pass doctor, got: ${JSON.stringify(unstagedAdd.report.diagnostics)}`
      );
      assert.equal(unstagedAdd.report.diagnostics.some((d) => d.code === "REF002"), false);

      assert.equal(runGit(sandbox, ["add", "docs/reference/"]).status, 0);
      const stagedAdd = runDoctorJson(sandbox);
      assert.equal(
        stagedAdd.status,
        0,
        `Staged new reference file + INDEX.md update must pass doctor, got: ${JSON.stringify(stagedAdd.report.diagnostics)}`
      );
      assert.equal(stagedAdd.report.diagnostics.some((d) => d.code === "REF002"), false);
    });
  });

  it("test_allow_protected_env_permits_committed_reference_file_edit", () => {
    withInitializedGitSandbox("ref002-override-", (sandbox) => {
      const refFile = path.join(sandbox, "docs", "reference", "vendor-spec.md");
      fs.writeFileSync(refFile, "# Vendor Spec\n\nFrozen baseline.\n", "utf8");
      fs.appendFileSync(
        path.join(sandbox, "docs", "reference", "INDEX.md"),
        "| `vendor-spec.md` | External vendor spec | Frozen |\n",
        "utf8"
      );
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify({ docs: { allowlist: { reference: ["vendor-spec.md"] } } }, null, 2),
        "utf8"
      );
      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(
        runGit(sandbox, ["commit", "-m", "chore: baseline"], {
          env: { ...cleanEnvWithoutProtectedOverride(), HARNESS_ALLOW_PROTECTED: "1" },
        }).status,
        0
      );

      fs.writeFileSync(refFile, "# Vendor Spec\n\nAuthorized maintainer fix.\n", "utf8");
      const allowed = runDoctorJson(sandbox, {
        env: { ...process.env, HARNESS_ALLOW_PROTECTED: "1" },
      });
      assert.equal(
        allowed.status,
        0,
        `HARNESS_ALLOW_PROTECTED=1 must permit committed reference edit, got: ${JSON.stringify(allowed.report.diagnostics)}`
      );
      assert.equal(allowed.report.diagnostics.some((d) => d.code === "REF002"), false);
    });
  });
});

describe("TestReferenceIndexTable", () => {
  it("test_reference_file_only_in_prose_or_wrong_column_fails_with_ref001", () => {
    withInitializedSandbox("ref001-prose-", (sandbox) => {
      const indexPath = path.join(sandbox, "docs", "reference", "INDEX.md");
      fs.writeFileSync(path.join(sandbox, "docs", "reference", "rfc-9110.md"), "# RFC 9110\n", "utf8");

      // Mentioned only in free prose outside the 3-column table
      fs.writeFileSync(
        indexPath,
        [
          "# Reference Index",
          "",
          "| 文件路径 | 来源链接 / 背景说明 | 备注 |",
          "| --- | --- | --- |",
          "",
          "See `rfc-9110.md` for HTTP semantics.",
          "",
        ].join("\n"),
        "utf8"
      );

      const proseOnly = runDoctorJson(sandbox);
      assert.notEqual(proseOnly.status, 0, "Reference file only mentioned in prose must fail REF001");
      assert.ok(
        proseOnly.report.diagnostics.some((d) => d.code === "REF001"),
        `Expected REF001 when file is only in free prose, got: ${JSON.stringify(proseOnly.report.diagnostics)}`
      );

      // Mentioned only in column 2 instead of column 1
      fs.writeFileSync(path.join(sandbox, "docs", "reference", "other-spec.md"), "# Other\n", "utf8");
      fs.writeFileSync(
        indexPath,
        [
          "# Reference Index",
          "",
          "| 文件路径 | 来源链接 / 背景说明 | 备注 |",
          "| --- | --- | --- |",
          "| `other-spec.md` | Supersedes rfc-9110.md | Frozen |",
          "",
        ].join("\n"),
        "utf8"
      );

      const wrongCol = runDoctorJson(sandbox);
      assert.notEqual(wrongCol.status, 0, "Reference file only mentioned in column 2 must fail REF001");
      assert.ok(
        wrongCol.report.diagnostics.some((d) => d.code === "REF001"),
        `Expected REF001 when file is only in column 2, got: ${JSON.stringify(wrongCol.report.diagnostics)}`
      );
    });
  });

  it("test_reference_index_row_with_wrong_column_count_fails_with_ref001", () => {
    const badTables = [
      {
        label: "2-column row",
        row: "| `rfc-9110.md` | HTTP semantics |",
      },
      {
        label: "4-column row",
        row: "| `rfc-9110.md` | HTTP semantics | Frozen | Extra column |",
      },
    ];

    for (const { label, row } of badTables) {
      withInitializedSandbox("ref001-colcount-", (sandbox) => {
        fs.writeFileSync(path.join(sandbox, "docs", "reference", "rfc-9110.md"), "# RFC 9110\n", "utf8");
        fs.writeFileSync(
          path.join(sandbox, "docs", "reference", "INDEX.md"),
          [
            "# Reference Index",
            "",
            "| 文件路径 | 来源链接 / 背景说明 | 备注 |",
            "| --- | --- | --- |",
            row,
            "",
          ].join("\n"),
          "utf8"
        );

        const res = runDoctorJson(sandbox);
        assert.notEqual(res.status, 0, `INDEX.md with ${label} must fail REF001`);
        assert.ok(
          res.report.diagnostics.some((d) => d.code === "REF001"),
          `Expected REF001 for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }
  });

  it("test_reference_file_in_column_one_of_three_column_table_passes_ref001", () => {
    withInitializedSandbox("ref001-valid-", (sandbox) => {
      fs.writeFileSync(path.join(sandbox, "docs", "reference", "rfc-9110.md"), "# RFC 9110\n", "utf8");
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify({ docs: { allowlist: { reference: ["rfc-9110.md"] } } }, null, 2),
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "reference", "INDEX.md"),
        [
          "# Reference Index",
          "",
          "| 文件路径 | 来源链接 / 背景说明 | 备注 |",
          "| --- | --- | --- |",
          "| `rfc-9110.md` | HTTP Semantics specification | Frozen |",
          "",
        ].join("\n"),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.ok, true);
      assert.equal(res.report.diagnostics.some((d) => d.code === "REF001"), false);
    });
  });
});

describe("TestAdrLifecycleEnforcement", () => {
  it("test_duplicate_adr_prefixes_across_active_and_superseded_fail_with_adr001", () => {
    withInitializedSandbox("adr001-dup-", (sandbox) => {
      const adrDir = path.join(sandbox, "docs", "adr");
      const supersededDir = path.join(adrDir, "superseded");

      // Duplicate 4-digit prefix inside docs/adr/
      fs.writeFileSync(path.join(adrDir, "0001-use-sqlite.md"), "# ADR-0001: SQLite\n\n- 状态: Accepted\n", "utf8");
      fs.writeFileSync(path.join(adrDir, "0001-use-postgres.md"), "# ADR-0001: Postgres\n\n- 状态: Accepted\n", "utf8");

      const activeDup = runDoctorJson(sandbox);
      assert.notEqual(activeDup.status, 0, "Duplicate active ADR 0001 prefixes must fail ADR001");
      assert.ok(
        activeDup.report.diagnostics.some((d) => d.code === "ADR001"),
        `Expected ADR001 on duplicate active prefixes, got: ${JSON.stringify(activeDup.report.diagnostics)}`
      );

      // Remove active duplicate, create duplicate across docs/adr/ and docs/adr/superseded/
      fs.rmSync(path.join(adrDir, "0001-use-postgres.md"), { force: true });
      fs.writeFileSync(path.join(adrDir, "0002-use-redis.md"), "# ADR-0002: Redis\n\n- 状态: Accepted\n", "utf8");
      fs.writeFileSync(path.join(adrDir, "0003-use-cache.md"), "# ADR-0003: Cache\n\n- 状态: Accepted\n", "utf8");
      fs.writeFileSync(
        path.join(supersededDir, "0002-use-memcached.md"),
        [
          "# ADR-0002: Memcached",
          "",
          "- 状态: Superseded by [ADR-0003](../0003-use-cache.md)",
          "",
          "## 失效说明",
          "",
          "Replaced by consolidated cache design.",
          "",
        ].join("\n"),
        "utf8"
      );

      const crossDup = runDoctorJson(sandbox);
      assert.notEqual(
        crossDup.status,
        0,
        "Duplicate 4-digit prefix across docs/adr/ and docs/adr/superseded/ must fail ADR001"
      );
      assert.ok(
        crossDup.report.diagnostics.some((d) => d.code === "ADR001"),
        `Expected ADR001 for cross-directory duplicate 0002, got: ${JSON.stringify(crossDup.report.diagnostics)}`
      );
    });
  });

  it("test_archived_adr_without_non_empty_sunset_section_fails_with_adr002", () => {
    withInitializedSandbox("adr002-sunset-", (sandbox) => {
      const adrDir = path.join(sandbox, "docs", "adr");
      const supersededFile = path.join(adrDir, "superseded", "0001-legacy-queue.md");
      fs.writeFileSync(
        path.join(adrDir, "0002-event-bus.md"),
        [
          "# ADR-0002: Event Bus",
          "",
          "- 状态: Accepted",
          "- 日期: 2026-04-12",
          "",
          "## Context",
          "",
          "Peak concurrency requires decoupled messaging.",
          "",
          "## Decision",
          "",
          "Adopt an event bus.",
          "",
          "## Consequences",
          "",
          "Higher throughput with explicit delivery semantics.",
          "",
        ].join("\n"),
        "utf8"
      );

      // Case 1: Has Superseded by header, but lacks sunset explanation section entirely
      fs.writeFileSync(
        supersededFile,
        [
          "# ADR-0001: Legacy Queue",
          "",
          "- 状态: Superseded by [ADR-0002](../0002-event-bus.md)",
          "",
          "## 背景",
          "",
          "Original queue choice.",
          "",
        ].join("\n"),
        "utf8"
      );
      const missingSection = runDoctorJson(sandbox);
      assert.notEqual(missingSection.status, 0, "Archived ADR without sunset section must fail ADR002");
      assert.ok(
        missingSection.report.diagnostics.some(
          (d) => d.code === "ADR002" && d.file === "docs/adr/superseded/0001-legacy-queue.md"
        ),
        `Expected ADR002 for missing sunset section, got: ${JSON.stringify(missingSection.report.diagnostics)}`
      );

      // Case 2: Has empty ## 失效说明 heading with no body text
      fs.writeFileSync(
        supersededFile,
        [
          "# ADR-0001: Legacy Queue",
          "",
          "- 状态: Superseded by [ADR-0002](../0002-event-bus.md)",
          "",
          "## 失效说明",
          "",
          "   ",
        ].join("\n"),
        "utf8"
      );
      const emptyCnSection = runDoctorJson(sandbox);
      assert.notEqual(emptyCnSection.status, 0, "Archived ADR with empty ## 失效说明 must fail ADR002");
      assert.ok(
        emptyCnSection.report.diagnostics.some((d) => d.code === "ADR002"),
        `Expected ADR002 for empty ## 失效说明, got: ${JSON.stringify(emptyCnSection.report.diagnostics)}`
      );

      // Case 3: Has empty ## Superseded Note heading
      fs.writeFileSync(
        supersededFile,
        [
          "# ADR-0001: Legacy Queue",
          "",
          "- Status: Superseded by [ADR-0002](../0002-event-bus.md)",
          "",
          "## Superseded Note",
          "",
        ].join("\n"),
        "utf8"
      );
      const emptyEnSection = runDoctorJson(sandbox);
      assert.notEqual(emptyEnSection.status, 0, "Archived ADR with empty ## Superseded Note must fail ADR002");
      assert.ok(
        emptyEnSection.report.diagnostics.some((d) => d.code === "ADR002"),
        `Expected ADR002 for empty ## Superseded Note, got: ${JSON.stringify(emptyEnSection.report.diagnostics)}`
      );

      // Case 4: Populating ## Superseded Note with non-empty explanation passes ADR002
      fs.writeFileSync(
        supersededFile,
        [
          "# ADR-0001: Legacy Queue",
          "",
          "- Status: Superseded by [ADR-0002](../0002-event-bus.md)",
          "- Date: 2026-04-10",
          "",
          "## Context",
          "",
          "Initial architecture used a single-process queue.",
          "",
          "## Decision",
          "",
          "Use an in-memory queue for early prototyping.",
          "",
          "## Consequences",
          "",
          "Simple initially but bounded by single-node capacity.",
          "",
          "## Superseded Note",
          "",
          "Queue throughput saturated under peak concurrency; replaced by ADR-0002.",
          "",
        ].join("\n"),
        "utf8"
      );
      const validNote = runDoctorJson(sandbox);
      assert.equal(validNote.status, 0, JSON.stringify(validNote.report.diagnostics));
      assert.equal(validNote.report.ok, true);
      assert.equal(validNote.report.diagnostics.some((d) => d.code === "ADR002"), false);
    });
  });

  it("test_adr_superseded_via_cli_passes_adr001_and_adr002", () => {
    withInitializedSandbox("adr-cli-flow-", (sandbox) => {
      assert.equal(runCli(sandbox, ["adr", "new", "adopt-esm"]).status, 0);
      const adr1 = path.join(sandbox, "docs", "adr", "0001-adopt-esm.md");
      fs.writeFileSync(
        adr1,
        fs
          .readFileSync(adr1, "utf8")
          .replace(/<!--[\s\S]*?-->/g, "Documented context, decision, and impact for ESM adoption."),
        "utf8"
      );
      assert.equal(
        runCli(sandbox, [
          "adr",
          "supersede",
          "0001",
          "adopt-strict-esm",
          "--reason",
          "Standardize native module loading across CLI and tests",
        ]).status,
        0
      );
      const adr2 = path.join(sandbox, "docs", "adr", "0002-adopt-strict-esm.md");
      fs.writeFileSync(
        adr2,
        fs
          .readFileSync(adr2, "utf8")
          .replace(/<!--[\s\S]*?-->/g, "Documented context, decision, and impact for strict ESM."),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.ok, true);
      assert.equal(
        res.report.diagnostics.some((d) => d.code === "ADR001" || d.code === "ADR002"),
        false
      );
    });
  });
});

describe("TestAntiMockEnforcement", () => {
  it("test_js_test_importing_builtin_mock_helper_fails_with_tst002", () => {
    withInitializedSandbox("tst002-js-import-", (sandbox) => {
      const testFile = path.join(sandbox, "tests", "payment.test.js");
      fs.mkdirSync(path.dirname(testFile), { recursive: true });
      fs.writeFileSync(
        testFile,
        [
          'import { describe, it, mock } from "node:test";',
          'describe("TestPayment", () => {',
          '  it("test_charge_returns_receipt", () => {',
          "    const ok = Boolean(mock);",
          "    if (!ok) throw new Error('unexpected');",
          "  });",
          "});",
          "",
        ].join("\n"),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "JS test importing mock from built-in test runner must fail TST002");
      assert.ok(
        res.report.diagnostics.some(
          (d) => d.code === "TST002" && d.file === "tests/payment.test.js"
        ),
        `Expected TST002 for tests/payment.test.js, got: ${JSON.stringify(res.report.diagnostics)}`
      );
    });
  });

  it("test_js_test_calling_mock_fn_method_or_timers_fails_with_tst002", () => {
    const snippets = [
      { label: "mock.fn", body: "const stub = mock.fn(() => 42);" },
      { label: "t.mock.method", body: 't.mock.method(target, "charge", () => 42);' },
      { label: "mock.timers", body: "mock.timers.enable();" },
    ];

    for (const { label, body } of snippets) {
      withInitializedSandbox("tst002-js-call-", (sandbox) => {
        const testFile = path.join(sandbox, "tests", "payment.test.js");
        fs.mkdirSync(path.dirname(testFile), { recursive: true });
        fs.writeFileSync(
          testFile,
          [
            'import { describe, it } from "node:test";',
            'describe("TestPayment", () => {',
            '  it("test_charge_returns_receipt", (t) => {',
            `    ${body}`,
            "  });",
            "});",
            "",
          ].join("\n"),
          "utf8"
        );

        const res = runDoctorJson(sandbox);
        assert.notEqual(res.status, 0, `JS test using ${label} must fail TST002`);
        assert.ok(
          res.report.diagnostics.some(
            (d) => d.code === "TST002" && d.file === "tests/payment.test.js"
          ),
          `Expected TST002 for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }
  });

  it("test_python_test_importing_mock_submodule_fails_with_tst002", () => {
    withInitializedSandbox("tst002-py-import-", (sandbox) => {
      const testFile = path.join(sandbox, "tests", "test_payment.py");
      fs.mkdirSync(path.dirname(testFile), { recursive: true });
      fs.writeFileSync(
        testFile,
        [
          "from unittest import mock",
          "",
          "class TestPayment:",
          "    def test_charge_returns_receipt(self):",
          "        assert True",
          "",
        ].join("\n"),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "Python test importing mock from unittest must fail TST002");
      assert.ok(
        res.report.diagnostics.some(
          (d) => d.code === "TST002" && d.file === "tests/test_payment.py"
        ),
        `Expected TST002 for tests/test_payment.py, got: ${JSON.stringify(res.report.diagnostics)}`
      );
    });
  });

  it("test_real_contract_tests_without_mocks_pass_tst002", () => {
    withInitializedSandbox("tst002-clean-", (sandbox) => {
      fs.mkdirSync(path.join(sandbox, "tests"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, "tests", "payment.test.js"),
        [
          'import assert from "node:assert/strict";',
          'import { describe, it } from "node:test";',
          'describe("TestPayment", () => {',
          '  it("test_charge_returns_receipt", () => {',
          "    assert.equal(1 + 1, 2);",
          "  });",
          "});",
          "",
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "tests", "test_payment.py"),
        [
          "class TestPayment:",
          "    def test_charge_returns_receipt(self):",
          "        assert 1 + 1 == 2",
          "",
        ].join("\n"),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.ok, true);
      assert.equal(res.report.diagnostics.some((d) => d.code === "TST002"), false);
    });
  });
});

describe("TestPythonTestClassNaming", () => {
  it("test_python_test_method_in_non_conforming_class_fails_with_tst001", () => {
    const invalidFixtures = [
      {
        label: "HelperSuite",
        content: [
          "class HelperSuite:",
          "    def test_valid_input_returns_tokens(self):",
          "        assert True",
          "",
        ].join("\n"),
      },
      {
        label: "lowercase testParser",
        content: [
          "class testParser:",
          "    def test_valid_input_returns_tokens(self):",
          "        assert True",
          "",
        ].join("\n"),
      },
      {
        label: "Test_underscore",
        content: [
          "class Test_parser:",
          "    def test_valid_input_returns_tokens(self):",
          "        assert True",
          "",
        ].join("\n"),
      },
      {
        label: "valid class followed by invalid class",
        content: [
          "class TestParser:",
          "    def test_valid_input_returns_tokens(self):",
          "        assert True",
          "",
          "class HelperSuite:",
          "    def test_empty_input_returns_empty_list(self):",
          "        assert True",
          "",
        ].join("\n"),
      },
    ];

    for (const { label, content } of invalidFixtures) {
      withInitializedSandbox("tst001-py-class-", (sandbox) => {
        const testFile = path.join(sandbox, "tests", "test_parser.py");
        fs.mkdirSync(path.dirname(testFile), { recursive: true });
        fs.writeFileSync(testFile, content, "utf8");

        const res = runDoctorJson(sandbox);
        assert.notEqual(res.status, 0, `Python test class ${label} must fail TST001`);
        assert.ok(
          res.report.diagnostics.some(
            (d) => d.code === "TST001" && d.file === "tests/test_parser.py"
          ),
          `Expected TST001 for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }
  });

  it("test_python_test_method_in_conforming_test_class_passes_tst001", () => {
    withInitializedSandbox("tst001-py-class-valid-", (sandbox) => {
      const testFile = path.join(sandbox, "tests", "test_parser.py");
      fs.mkdirSync(path.dirname(testFile), { recursive: true });
      fs.writeFileSync(
        testFile,
        [
          "class TestParser:",
          "    def test_valid_input_returns_tokens(self):",
          "        assert True",
          "",
          "class Test2FAChecker(object):",
          "    def test_valid_code_grants_access(self):",
          "        assert True",
          "",
        ].join("\n"),
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.ok, true);
      assert.equal(res.report.diagnostics.some((d) => d.code === "TST001"), false);
    });
  });
});

describe("TestLeanDocsEnforcement", () => {
  it("test_har001_arc001_and_sync001_are_not_registered_or_emitted_on_minimal_repo", () => {
    withInitializedSandbox("lean-docs-no-har-arc-sync-", (sandbox) => {
      // Remove optional entry files and docs directory; only GIT001/DIR001 etc. may apply, never HAR001/ARC001/SYNC001
      fs.rmSync(path.join(sandbox, "README.md"), { force: true });
      fs.rmSync(path.join(sandbox, "AGENTS.md"), { force: true });
      fs.rmSync(path.join(sandbox, "docs"), { recursive: true, force: true });

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.ok, true);
      assert.equal(
        res.report.diagnostics.some((d) => ["HAR001", "ARC001", "SYNC001"].includes(d.code)),
        false,
        `HAR001/ARC001/SYNC001 must never be emitted, got: ${JSON.stringify(res.report.diagnostics)}`
      );

      for (const removedCode of ["HAR001", "ARC001", "SYNC001"]) {
        const ruleRes = runCli(sandbox, ["rule", removedCode]);
        assert.notEqual(ruleRes.status, 0, `Removed rule ${removedCode} must not be registered`);
      }
    });
  });

  it("test_dir001_allows_four_docs_subdirs_and_legacy_projects_md_while_rejecting_architecture_and_docs_readme", () => {
    withInitializedSandbox("lean-docs-dir001-", (sandbox) => {
      // Valid files under adr/, standards/, runbooks/, reference/ and legacy root PROJECTS.md pass cleanly
      fs.writeFileSync(
        path.join(sandbox, "docs", "adr", "0001-adopt-esm.md"),
        [
          "# ADR-0001: Adopt ESM",
          "",
          "- Status: Accepted",
          "- Date: 2026-04-12",
          "",
          "## Context",
          "",
          "Standardize module format across CLI and tests.",
          "",
          "## Decision",
          "",
          "Use native ES modules.",
          "",
          "## Consequences",
          "",
          "Consistent imports without transpilation.",
          "",
        ].join("\n"),
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "standards", "api-style.md"),
        "# API Style\n\nKeep CLI flags consistent.\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(sandbox, "docs", "runbooks", "release.md"),
        "# Release\n\nRun checks.\n",
        "utf8"
      );
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            docs: {
              allowlist: {
                standards: ["api-style.md"],
                runbooks: ["release.md"],
              },
            },
          },
          null,
          2
        ),
        "utf8"
      );
      fs.writeFileSync(path.join(sandbox, "PROJECTS.md"), "# Legacy Projects\n", "utf8");
      const valid = runDoctorJson(sandbox);
      assert.equal(valid.status, 0, JSON.stringify(valid.report.diagnostics));
      assert.deepEqual(valid.report.diagnostics, []);

      // Adding docs/architecture/ and docs/README.md must both be rejected by DIR001
      fs.mkdirSync(path.join(sandbox, "docs", "architecture"), { recursive: true });
      fs.writeFileSync(path.join(sandbox, "docs", "architecture", "overview.md"), "# Overview\n", "utf8");
      fs.writeFileSync(path.join(sandbox, "docs", "README.md"), "# Docs\n", "utf8");

      const rejected = runDoctorJson(sandbox);
      assert.notEqual(rejected.status, 0, "docs/architecture/ and docs/README.md must fail DIR001");
      assert.ok(
        rejected.report.diagnostics.some((d) => d.code === "DIR001" && d.file === "docs/architecture"),
        `Expected DIR001 on docs/architecture, got: ${JSON.stringify(rejected.report.diagnostics)}`
      );
      assert.ok(
        rejected.report.diagnostics.some((d) => d.code === "DIR001" && d.file === "docs/README.md"),
        `Expected DIR001 on docs/README.md, got: ${JSON.stringify(rejected.report.diagnostics)}`
      );
    });
  });
});
