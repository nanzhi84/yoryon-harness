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
  fs.mkdirSync(path.join(templatesDir, "docs", "standards"), { recursive: true });
  fs.mkdirSync(path.join(templatesDir, "docs", "runbooks"), { recursive: true });
  fs.copyFileSync(path.join(sandbox, "README.md"), path.join(templatesDir, "README.md"));
  fs.copyFileSync(path.join(sandbox, "AGENTS.md"), path.join(templatesDir, "AGENTS.md"));
  fs.copyFileSync(
    path.join(sandbox, "docs", "adr", "TEMPLATE.md"),
    path.join(templatesDir, "docs", "adr", "TEMPLATE.md")
  );
  fs.copyFileSync(
    path.join(sandbox, "docs", "reference", "INDEX.md"),
    path.join(templatesDir, "docs", "reference", "INDEX.md")
  );
  fs.writeFileSync(path.join(templatesDir, "docs", "adr", "superseded", ".gitkeep"), "", "utf8");
  fs.writeFileSync(path.join(templatesDir, "docs", "standards", ".gitkeep"), "", "utf8");
  fs.writeFileSync(path.join(templatesDir, "docs", "runbooks", ".gitkeep"), "", "utf8");
}

function initGitRepo(sandbox) {
  assert.equal(runGit(sandbox, ["init", "-q"]).status, 0);
  assert.equal(runGit(sandbox, ["config", "user.name", "Harness Test"]).status, 0);
  assert.equal(runGit(sandbox, ["config", "user.email", "test@example.com"]).status, 0);
}

describe("TestTemplateSyncBehavior", () => {
  it("test_sync_preserves_custom_agents_md_and_creates_starter_when_missing", () => {
    const sandbox = initHarnessSandbox("template-sync-preserve-");
    try {
      const customAgents = "# AGENTS.md\n\nVerify changes with `pytest` and `harness doctor`.\n";
      const customReadme = "# Custom Project\n\nKeep this untouched on sync.\n";
      fs.writeFileSync(path.join(sandbox, "AGENTS.md"), customAgents, "utf8");
      fs.writeFileSync(path.join(sandbox, "README.md"), customReadme, "utf8");

      // Default harness sync preserves existing custom AGENTS.md and README.md
      const syncRes = runCli(sandbox, ["sync"]);
      assert.equal(syncRes.status, 0, syncRes.stderr + syncRes.stdout);
      assert.equal(
        fs.readFileSync(path.join(sandbox, "AGENTS.md"), "utf8"),
        customAgents,
        "harness sync without --force must preserve existing custom AGENTS.md"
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
      assert.equal(
        fs.existsSync(path.join(sandbox, ".agents", "hooks.json")),
        true,
        "harness sync must still install .agents/hooks.json"
      );

      // When AGENTS.md is missing, harness sync creates the starter template
      fs.rmSync(path.join(sandbox, "AGENTS.md"), { force: true });
      const recreateRes = runCli(sandbox, ["sync"]);
      assert.equal(recreateRes.status, 0, recreateRes.stderr + recreateRes.stdout);
      assert.equal(
        fs.readFileSync(path.join(sandbox, "AGENTS.md"), "utf8"),
        fs.readFileSync(path.join(REPO_ROOT, "templates", "AGENTS.md"), "utf8"),
        "harness sync must create starter AGENTS.md when missing"
      );

      const doctorAfter = runDoctorJson(sandbox);
      assert.equal(doctorAfter.status, 0, JSON.stringify(doctorAfter.report.diagnostics));
      assert.equal(doctorAfter.report.ok, true);
      assert.deepEqual(doctorAfter.report.diagnostics, []);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("test_sync_with_force_resets_agents_md_to_starter_template", () => {
    const sandbox = initHarnessSandbox("template-sync-force-");
    try {
      const customAgents = "# AGENTS.md\n\nCustom project instructions.\n";
      const customReadme = "# Custom Project\n\nCustom README.\n";
      fs.writeFileSync(path.join(sandbox, "AGENTS.md"), customAgents, "utf8");
      fs.writeFileSync(path.join(sandbox, "README.md"), customReadme, "utf8");

      const forceRes = runCli(sandbox, ["sync", "--force"]);
      assert.equal(forceRes.status, 0, forceRes.stderr + forceRes.stdout);

      assert.equal(
        fs.readFileSync(path.join(sandbox, "AGENTS.md"), "utf8"),
        fs.readFileSync(path.join(REPO_ROOT, "templates", "AGENTS.md"), "utf8"),
        "harness sync --force must reset AGENTS.md to starter templates/AGENTS.md"
      );
      assert.equal(
        fs.readFileSync(path.join(sandbox, "README.md"), "utf8"),
        customReadme,
        "harness sync --force must still preserve project README.md"
      );

      const doctorAfter = runDoctorJson(sandbox);
      assert.equal(doctorAfter.status, 0, JSON.stringify(doctorAfter.report.diagnostics));
      assert.equal(doctorAfter.report.ok, true);
      assert.deepEqual(doctorAfter.report.diagnostics, []);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("test_sync001_is_removed_and_diverged_agents_md_passes_doctor", () => {
    const sandbox = initHarnessSandbox("template-sync-no-sync001-");
    try {
      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify({ rootAllowlist: ["templates"] }, null, 2),
        "utf8"
      );
      copyTemplateMastersFromInitializedSandbox(sandbox);

      fs.writeFileSync(
        path.join(sandbox, "AGENTS.md"),
        "# AGENTS.md\n\nProject-specific verification command: `npm test`.\n",
        "utf8"
      );

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.ok, true);
      assert.deepEqual(res.report.diagnostics, []);
      assert.equal(
        res.report.diagnostics.some((d) => d.code === "SYNC001"),
        false,
        "SYNC001 must not be emitted when root AGENTS.md differs from templates/AGENTS.md"
      );

      const ruleRes = runCli(sandbox, ["rule", "SYNC001"]);
      assert.notEqual(ruleRes.status, 0, "SYNC001 must not be registered in harness rule");
      const allRulesRes = runCli(sandbox, ["rule", "--all"]);
      assert.equal(allRulesRes.status, 0, allRulesRes.stderr);
      assert.equal(allRulesRes.stdout.includes("SYNC001"), false, "rule --all must not list SYNC001");
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

describe("TestProtectedPathsEnforcement", () => {
  it("test_tst003_blocks_edits_to_protected_paths_including_sync_force_unless_override_env_set", () => {
    const sandbox = initHarnessSandbox("tst003-protected-paths-");
    try {
      initGitRepo(sandbox);
      copyTemplateMastersFromInitializedSandbox(sandbox);

      fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            rootAllowlist: ["templates"],
            protectedPaths: ["AGENTS.md", "templates/AGENTS.md"],
          },
          null,
          2
        ),
        "utf8"
      );

      const baselineAgents = "# AGENTS.md\n\nProject baseline rules.\n";
      fs.writeFileSync(path.join(sandbox, "AGENTS.md"), baselineAgents, "utf8");
      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(
        runGit(sandbox, ["commit", "-m", "chore: commit protected baseline"], {
          env: { ...process.env, HARNESS_ALLOW_PROTECTED: "1" },
        }).status,
        0
      );

      const cleanBaseline = runDoctorJson(sandbox);
      assert.equal(cleanBaseline.status, 0, JSON.stringify(cleanBaseline.report.diagnostics));

      // Arbitrary edit to protected AGENTS.md must fail TST003
      fs.writeFileSync(path.join(sandbox, "AGENTS.md"), "# AGENTS.md\n\nUnauthorized edit.\n", "utf8");
      const arbitraryEdit = runDoctorJson(sandbox);
      assert.notEqual(arbitraryEdit.status, 0, "Arbitrary edit to protected AGENTS.md must fail TST003");
      assert.ok(
        arbitraryEdit.report.diagnostics.some((d) => d.code === "TST003" && d.file === "AGENTS.md"),
        `Expected TST003 for AGENTS.md, got: ${JSON.stringify(arbitraryEdit.report.diagnostics)}`
      );

      // Even overwriting with starter via `harness sync --force` must fail TST003 (no canonical exemption)
      const forceSyncRes = runCli(sandbox, ["sync", "--force"]);
      assert.equal(forceSyncRes.status, 0, forceSyncRes.stderr + forceSyncRes.stdout);
      const afterForceSync = runDoctorJson(sandbox);
      assert.notEqual(
        afterForceSync.status,
        0,
        "Protected AGENTS.md modified by sync --force must still trigger TST003 without HARNESS_ALLOW_PROTECTED=1"
      );
      assert.ok(
        afterForceSync.report.diagnostics.some((d) => d.code === "TST003" && d.file === "AGENTS.md"),
        `Expected TST003 for AGENTS.md after sync --force, got: ${JSON.stringify(afterForceSync.report.diagnostics)}`
      );

      // Modifying templates/AGENTS.md also triggers TST003
      fs.appendFileSync(path.join(sandbox, "templates", "AGENTS.md"), "\n<!-- edit -->\n", "utf8");
      const templateEdit = runDoctorJson(sandbox);
      assert.ok(
        templateEdit.report.diagnostics.some(
          (d) => d.code === "TST003" && d.file === "templates/AGENTS.md"
        ),
        `Expected TST003 for templates/AGENTS.md, got: ${JSON.stringify(templateEdit.report.diagnostics)}`
      );

      // With HARNESS_ALLOW_PROTECTED=1, TST003 is bypassed
      const withOverride = runDoctorJson(sandbox, {
        env: { ...process.env, HARNESS_ALLOW_PROTECTED: "1" },
      });
      assert.equal(
        withOverride.status,
        0,
        `Expected HARNESS_ALLOW_PROTECTED=1 to bypass TST003, got: ${JSON.stringify(withOverride.report.diagnostics)}`
      );
      assert.equal(withOverride.report.diagnostics.some((d) => d.code === "TST003"), false);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
