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

function createTempSandbox(prefix) {
  fs.mkdirSync(path.join(REPO_ROOT, "work"), { recursive: true });
  return fs.mkdtempSync(path.join(REPO_ROOT, "work", prefix));
}

function initHarnessSandbox(prefix) {
  const sandbox = createTempSandbox(prefix);
  const initRes = runCli(sandbox, ["init"]);
  assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);
  return sandbox;
}

function copyTemplateMastersFromInitializedSandbox(sandbox) {
  const templatesDir = path.join(sandbox, "templates");
  fs.mkdirSync(path.join(templatesDir, "docs", "reference"), { recursive: true });
  fs.mkdirSync(path.join(templatesDir, "docs", "adr", "superseded"), { recursive: true });
  fs.mkdirSync(path.join(templatesDir, "docs", "runbooks"), { recursive: true });
  fs.copyFileSync(path.join(sandbox, "README.md"), path.join(templatesDir, "README.md"));
  fs.copyFileSync(path.join(sandbox, "AGENTS.md"), path.join(templatesDir, "AGENTS.md"));
  fs.copyFileSync(
    path.join(sandbox, "docs", "reference", "INDEX.md"),
    path.join(templatesDir, "docs", "reference", "INDEX.md")
  );
  fs.writeFileSync(path.join(templatesDir, "docs", "adr", "superseded", ".gitkeep"), "", "utf8");
  fs.writeFileSync(path.join(templatesDir, "docs", "runbooks", ".gitkeep"), "", "utf8");
}

function initGitRepo(sandbox) {
  assert.equal(runGit(sandbox, ["init", "-q"]).status, 0);
  assert.equal(runGit(sandbox, ["config", "user.name", "Harness Test"]).status, 0);
  assert.equal(runGit(sandbox, ["config", "user.email", "test@example.com"]).status, 0);
}

describe("TestTemplateSyncGuard", () => {
  it("test_drifted_root_agents_md_fails_doctor_with_sync001_and_passes_after_sync", () => {
    const sandbox = initHarnessSandbox("template-sync-agents-");
    try {
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify({ rootAllowlist: ["templates"] }, null, 2),
        "utf8"
      );
      copyTemplateMastersFromInitializedSandbox(sandbox);

      const baseline = runDoctorJson(sandbox);
      assert.equal(baseline.status, 0, JSON.stringify(baseline.report.diagnostics));
      assert.equal(baseline.report.ok, true);

      fs.appendFileSync(path.join(sandbox, "AGENTS.md"), "\n<!-- drifted local agents edit -->\n", "utf8");

      const drifted = runDoctorJson(sandbox);
      assert.notEqual(drifted.status, 0, "Drifted root AGENTS.md must fail harness doctor");
      assert.equal(drifted.report.ok, false);
      const syncDiag = drifted.report.diagnostics.find(
        (d) =>
          d.code === "SYNC001" &&
          (d.file === "AGENTS.md" || (d.message || "").includes("AGENTS.md"))
      );
      assert.ok(
        syncDiag,
        `Expected SYNC001 diagnostic for AGENTS.md, got: ${JSON.stringify(drifted.report.diagnostics)}`
      );
      assert.match(
        syncDiag.fix || "",
        /sync/i,
        `Expected SYNC001 fix hint to mention sync, got: ${JSON.stringify(syncDiag)}`
      );

      const syncRes = runCli(sandbox, ["sync"]);
      assert.equal(syncRes.status, 0, syncRes.stderr + syncRes.stdout);

      const synced = runDoctorJson(sandbox);
      assert.equal(synced.status, 0, JSON.stringify(synced.report.diagnostics));
      assert.equal(synced.report.ok, true);
      assert.equal(
        synced.report.diagnostics.some((d) => d.code === "SYNC001"),
        false,
        "SYNC001 must clear after running harness sync"
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("test_sync_updates_only_agents_md_and_does_not_manage_removed_docs", () => {
    const sandbox = initHarnessSandbox("template-sync-only-agents-");
    try {
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify({ rootAllowlist: ["templates"] }, null, 2),
        "utf8"
      );
      copyTemplateMastersFromInitializedSandbox(sandbox);

      const customReadme = "# Custom Project\n\nKeep this untouched on sync.\n";
      fs.writeFileSync(path.join(sandbox, "README.md"), customReadme, "utf8");
      fs.writeFileSync(path.join(sandbox, "AGENTS.md"), "# AGENTS.md\n\nDrifted copy.\n", "utf8");

      // A stray templates/docs/README.md must not trigger SYNC001 (SYNC001 tracks only AGENTS.md)
      fs.writeFileSync(path.join(sandbox, "templates", "docs", "README.md"), "# Legacy Docs\n", "utf8");
      const beforeSync = runDoctorJson(sandbox);
      assert.equal(
        beforeSync.report.diagnostics.some(
          (d) => d.code === "SYNC001" && (d.file === "docs/README.md" || (d.message || "").includes("docs/README.md"))
        ),
        false,
        `SYNC001 must NOT track docs/README.md, got: ${JSON.stringify(beforeSync.report.diagnostics)}`
      );
      assert.ok(
        beforeSync.report.diagnostics.some((d) => d.code === "SYNC001" && d.file === "AGENTS.md"),
        `Expected SYNC001 for drifted AGENTS.md, got: ${JSON.stringify(beforeSync.report.diagnostics)}`
      );

      const syncRes = runCli(sandbox, ["sync"]);
      assert.equal(syncRes.status, 0, syncRes.stderr + syncRes.stdout);

      assert.equal(
        fs.readFileSync(path.join(sandbox, "AGENTS.md"), "utf8"),
        fs.readFileSync(path.join(REPO_ROOT, "templates", "AGENTS.md"), "utf8"),
        "harness sync must sync AGENTS.md from templates/AGENTS.md"
      );
      assert.equal(
        fs.readFileSync(path.join(sandbox, "README.md"), "utf8"),
        customReadme,
        "harness sync must preserve project README.md"
      );
      for (const removedRel of ["docs/README.md", "PROJECTS.md", "docs/architecture"]) {
        assert.equal(
          fs.existsSync(path.join(sandbox, removedRel)),
          false,
          `harness sync must NOT create ${removedRel}`
        );
      }

      const afterSync = runDoctorJson(sandbox);
      assert.equal(afterSync.status, 0, JSON.stringify(afterSync.report.diagnostics));
      assert.equal(afterSync.report.ok, true);
      assert.deepEqual(afterSync.report.diagnostics, []);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("test_modified_template_master_without_sync_fails_doctor_with_sync001", () => {
    const sandbox = initHarnessSandbox("template-sync-master-drift-");
    try {
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify({ rootAllowlist: ["templates"] }, null, 2),
        "utf8"
      );
      copyTemplateMastersFromInitializedSandbox(sandbox);

      fs.appendFileSync(
        path.join(sandbox, "templates", "AGENTS.md"),
        "\n<!-- template master edited without syncing -->\n",
        "utf8"
      );

      const drifted = runDoctorJson(sandbox);
      assert.notEqual(drifted.status, 0, "Drifted templates/AGENTS.md must fail harness doctor");
      assert.ok(
        drifted.report.diagnostics.some((d) => d.code === "SYNC001"),
        `Expected SYNC001 when templates/AGENTS.md diverges from AGENTS.md, got: ${JSON.stringify(drifted.report.diagnostics)}`
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("test_downstream_repo_without_templates_dir_does_not_trigger_sync001", () => {
    const sandbox = initHarnessSandbox("template-sync-downstream-");
    try {
      assert.equal(fs.existsSync(path.join(sandbox, "templates")), false);
      fs.appendFileSync(path.join(sandbox, "AGENTS.md"), "\n<!-- downstream custom note -->\n", "utf8");

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.ok, true);
      assert.equal(
        res.report.diagnostics.some((d) => d.code === "SYNC001"),
        false,
        "SYNC001 must NOT trigger in downstream repos lacking templates/AGENTS.md"
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

describe("TestProtectedTemplateSyncExemption", () => {
  it("test_downstream_arbitrary_edit_fails_tst003_while_sync_passes_without_override", () => {
    const sandbox = initHarnessSandbox("tst003-sync-downstream-");
    try {
      initGitRepo(sandbox);
      assert.equal(fs.existsSync(path.join(sandbox, "templates")), false);

      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify({ protectedPaths: ["AGENTS.md"] }, null, 2),
        "utf8"
      );

      // Commit older baseline version of AGENTS.md
      fs.writeFileSync(path.join(sandbox, "AGENTS.md"), "# AGENTS.md\n\nPrevious baseline version.\n", "utf8");
      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(
        runGit(sandbox, ["commit", "-m", "chore: commit older baseline"], {
          env: { ...process.env, HARNESS_ALLOW_PROTECTED: "1" },
        }).status,
        0
      );

      const cleanBaseline = runDoctorJson(sandbox);
      assert.equal(cleanBaseline.status, 0, JSON.stringify(cleanBaseline.report.diagnostics));

      // Arbitrary edit to protected AGENTS.md must fail TST003
      fs.writeFileSync(path.join(sandbox, "AGENTS.md"), "# AGENTS.md\n\nArbitrary unauthorized edit.\n", "utf8");

      const arbitraryEdit = runDoctorJson(sandbox);
      assert.notEqual(arbitraryEdit.status, 0, "Arbitrary edit to protected AGENTS.md must fail doctor");
      assert.ok(
        arbitraryEdit.report.diagnostics.some((d) => d.code === "TST003" && d.file === "AGENTS.md"),
        `Expected TST003 for AGENTS.md, got: ${JSON.stringify(arbitraryEdit.report.diagnostics)}`
      );

      // Updating via harness sync (matching CLI canonical templates/AGENTS.md) must pass doctor WITHOUT HARNESS_ALLOW_PROTECTED=1
      const syncRes = runCli(sandbox, ["sync"]);
      assert.equal(syncRes.status, 0, syncRes.stderr + syncRes.stdout);

      const syncedUnstaged = runDoctorJson(sandbox);
      assert.equal(
        syncedUnstaged.status,
        0,
        `Expected canonical harness sync update to pass doctor without HARNESS_ALLOW_PROTECTED=1, got: ${JSON.stringify(syncedUnstaged.report.diagnostics)}`
      );
      assert.equal(syncedUnstaged.report.ok, true);
      assert.equal(
        syncedUnstaged.report.diagnostics.some((d) => d.code === "TST003"),
        false,
        "Canonical template update via harness sync must be exempt from TST003"
      );

      // Staging the canonical synced AGENTS.md must also remain exempt from TST003
      assert.equal(runGit(sandbox, ["add", "AGENTS.md"]).status, 0);
      const syncedStaged = runDoctorJson(sandbox);
      assert.equal(
        syncedStaged.status,
        0,
        `Expected staged canonical sync update to pass doctor without HARNESS_ALLOW_PROTECTED=1, got: ${JSON.stringify(syncedStaged.report.diagnostics)}`
      );
      assert.equal(syncedStaged.report.diagnostics.some((d) => d.code === "TST003"), false);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("test_modifying_protected_template_master_triggers_tst003_unless_override_env_set", () => {
    const sandbox = initHarnessSandbox("tst003-template-master-");
    try {
      initGitRepo(sandbox);
      copyTemplateMastersFromInitializedSandbox(sandbox);

      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            rootAllowlist: ["templates"],
            protectedPaths: [
              "AGENTS.md",
              "templates/AGENTS.md",
            ],
          },
          null,
          2
        ),
        "utf8"
      );

      const canonicalAgents = fs.readFileSync(path.join(sandbox, "templates", "AGENTS.md"), "utf8");

      // Commit an older version of templates/AGENTS.md + AGENTS.md so overwriting with canonical text still diffs HEAD
      const olderMaster = "# AGENTS.md\n\nOlder template master.\n";
      fs.writeFileSync(path.join(sandbox, "templates", "AGENTS.md"), olderMaster, "utf8");
      fs.writeFileSync(path.join(sandbox, "AGENTS.md"), olderMaster, "utf8");

      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(
        runGit(sandbox, ["commit", "-m", "chore: baseline template masters"], {
          env: { ...process.env, HARNESS_ALLOW_PROTECTED: "1" },
        }).status,
        0
      );

      const baseline = runDoctorJson(sandbox);
      assert.equal(baseline.status, 0, JSON.stringify(baseline.report.diagnostics));

      // Overwriting templates/AGENTS.md even with canonical content MUST still trigger TST003
      fs.writeFileSync(path.join(sandbox, "templates", "AGENTS.md"), canonicalAgents, "utf8");
      fs.writeFileSync(path.join(sandbox, "AGENTS.md"), canonicalAgents, "utf8");

      const withoutOverride = runDoctorJson(sandbox);
      assert.notEqual(
        withoutOverride.status,
        0,
        "Modifying protected templates/AGENTS.md must still trigger TST003 without HARNESS_ALLOW_PROTECTED=1"
      );
      assert.ok(
        withoutOverride.report.diagnostics.some(
          (d) => d.code === "TST003" && d.file === "templates/AGENTS.md"
        ),
        `Expected TST003 for templates/AGENTS.md, got: ${JSON.stringify(withoutOverride.report.diagnostics)}`
      );

      // Arbitrary edit to templates/AGENTS.md also triggers TST003 without override
      fs.appendFileSync(
        path.join(sandbox, "templates", "AGENTS.md"),
        "\n<!-- arbitrary edit -->\n",
        "utf8"
      );
      fs.appendFileSync(path.join(sandbox, "AGENTS.md"), "\n<!-- arbitrary edit -->\n", "utf8");

      const arbitraryMasterEdit = runDoctorJson(sandbox);
      assert.ok(
        arbitraryMasterEdit.report.diagnostics.some(
          (d) => d.code === "TST003" && d.file === "templates/AGENTS.md"
        ),
        `Expected TST003 on arbitrary templates/AGENTS.md edit, got: ${JSON.stringify(arbitraryMasterEdit.report.diagnostics)}`
      );

      // With HARNESS_ALLOW_PROTECTED=1, TST003 is bypassed
      const withOverride = runDoctorJson(sandbox, {
        env: { ...process.env, HARNESS_ALLOW_PROTECTED: "1" },
      });
      assert.equal(
        withOverride.status,
        0,
        `Expected HARNESS_ALLOW_PROTECTED=1 to allow template master update, got: ${JSON.stringify(withOverride.report.diagnostics)}`
      );
      assert.equal(withOverride.report.diagnostics.some((d) => d.code === "TST003"), false);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
