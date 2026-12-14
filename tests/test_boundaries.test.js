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

function runDoctorJson(cwd, options = {}) {
  const res = runCli(cwd, ["doctor", "--json"], options);
  assert.ok(
    res.stdout.trim().length > 0,
    `Expected JSON stdout from doctor, stderr: ${res.stderr}`
  );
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

function writeFile(sandbox, relPath, content) {
  const absPath = path.join(sandbox, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, "utf8");
}

function writeHarnessConfig(sandbox, config) {
  writeFile(sandbox, ".agents/harness.json", JSON.stringify(config, null, 2) + "\n");
}

function makeJsTest(importLines, bodyLines = ["assert.equal(1 + 1, 2);"], preambleLines = []) {
  return [
    ...preambleLines,
    'import assert from "node:assert/strict";',
    'import { describe, it } from "node:test";',
    ...importLines,
    "",
    'describe("TestBoundarySample", () => {',
    '  it("test_boundary_behavior_matches_contract", async () => {',
    ...bodyLines.map((line) => `    ${line}`),
    "  });",
    "});",
    "",
  ].join("\n");
}

function makePyTest(importLines, bodyLines = ["assert True"], preambleLines = []) {
  return [
    ...preambleLines,
    ...importLines,
    "",
    "class TestBoundarySample:",
    "    def test_boundary_behavior_matches_contract(self):",
    ...bodyLines.map((line) => `        ${line}`),
    "",
  ].join("\n");
}

function seedPythonPackageFiles(sandbox, rootDir) {
  writeFile(
    sandbox,
    `${rootDir}/__init__.py`,
    [
      '__version__ = "1.0.0"',
      "class Client:",
      "    pass",
      "def _private_fn():",
      "    return 1",
      "def _hidden():",
      "    return 2",
      "",
    ].join("\n")
  );
  writeFile(sandbox, `${rootDir}/api.py`, "def run():\n    return 'ok'\n");
  writeFile(sandbox, `${rootDir}/internal.py`, "def parser():\n    return []\n");
  writeFile(sandbox, `${rootDir}/_internal.py`, "x = 42\n");
  writeFile(sandbox, `${rootDir}/core/__init__.py`, "");
  writeFile(sandbox, `${rootDir}/core/db.py`, "class Engine:\n    pass\n");
  writeFile(sandbox, "tests/fixtures/__init__.py", "");
  writeFile(sandbox, "tests/fixtures/helper.py", "def build():\n    return {}\n");
}

describe("TestBoundaryRuleRegistration", () => {
  it("test_rule_cli_documents_tst005_and_lists_it_in_rule_all", () => {
    const singleRes = runCli(REPO_ROOT, ["rule", "TST005"]);
    assert.equal(
      singleRes.status,
      0,
      `Expected 'harness rule TST005' to exit 0, stderr: ${singleRes.stderr}`
    );
    assert.match(singleRes.stdout, /#\s*TST005:/);
    assert.match(singleRes.stdout, /What it checks:/);
    assert.match(singleRes.stdout, /How to fix:/);

    const allRes = runCli(REPO_ROOT, ["rule", "--all"]);
    assert.equal(
      allRes.status,
      0,
      `Expected 'harness rule --all' to exit 0, stderr: ${allRes.stderr}`
    );
    assert.match(
      allRes.stdout,
      /#\s*TST005:/,
      "Expected 'harness rule --all' output to include TST005"
    );
  });

  it("test_absent_test_boundaries_config_leaves_tst005_dormant", () => {
    withInitializedSandbox("tst005-dormant-", (sandbox) => {
      writeFile(sandbox, "src/internal.js", "export function _secret() { return 1; }\n");
      writeFile(
        sandbox,
        "tests/sample.test.js",
        makeJsTest(['import { _secret } from "../src/internal.js";'], ["assert.equal(_secret(), 1);"])
      );

      // Case 1: No .agents/harness.json at all
      const withoutConfig = runDoctorJson(sandbox);
      assert.equal(
        withoutConfig.status,
        0,
        `Without testBoundaries config, TST005 must stay dormant, got: ${JSON.stringify(withoutConfig.report.diagnostics)}`
      );
      assert.equal(withoutConfig.report.ok, true);
      assert.equal(
        withoutConfig.report.diagnostics.some((d) => d.code === "TST005"),
        false
      );

      // Case 2: .agents/harness.json present without testBoundaries key
      writeHarnessConfig(sandbox, { rootAllowlist: ["templates"] });
      const withoutKey = runDoctorJson(sandbox);
      assert.equal(
        withoutKey.status,
        0,
        `When .agents/harness.json omits testBoundaries, TST005 must stay dormant, got: ${JSON.stringify(withoutKey.report.diagnostics)}`
      );
      assert.equal(withoutKey.report.ok, true);
      assert.equal(
        withoutKey.report.diagnostics.some((d) => d.code === "TST005"),
        false
      );
    });
  });
});

describe("TestBoundaryConfigValidation", () => {
  it("test_valid_test_boundaries_configs_pass_cfg001", () => {
    const validConfigs = [
      {
        label: "full schema",
        config: {
          testBoundaries: {
            sourceRoots: ["src"],
            publicEntries: ["src/index.js"],
            forbidPrivateSymbols: true,
            exemptFiles: ["tests/legacy.test.js"],
          },
        },
      },
      {
        label: "minimal pure black-box config with empty publicEntries",
        config: {
          testBoundaries: {
            publicEntries: [],
          },
        },
      },
      {
        label: "forbidPrivateSymbols false with multiple entries",
        config: {
          testBoundaries: {
            sourceRoots: ["src", "lib"],
            publicEntries: ["src/index.js", "src/public/*.ts"],
            forbidPrivateSymbols: false,
            exemptFiles: ["tests/legacy_*.test.js"],
          },
        },
      },
    ];

    for (const { label, config } of validConfigs) {
      withInitializedSandbox("tst005-cfg-valid-", (sandbox) => {
        writeHarnessConfig(sandbox, config);
        const res = runDoctorJson(sandbox);
        assert.equal(
          res.status,
          0,
          `Valid testBoundaries config (${label}) must pass doctor, got: ${JSON.stringify(res.report.diagnostics)}`
        );
        assert.equal(res.report.ok, true);
        assert.equal(
          res.report.diagnostics.some((d) => d.code === "CFG001"),
          false
        );
      });
    }
  });

  it("test_non_object_test_boundaries_fails_doctor_with_cfg001", () => {
    const nonObjectValues = [
      { label: "null", value: null },
      { label: "boolean", value: true },
      { label: "string", value: "src" },
      { label: "array", value: ["src/index.js"] },
      { label: "number", value: 42 },
    ];

    for (const { label, value } of nonObjectValues) {
      withInitializedSandbox("tst005-cfg-nonobj-", (sandbox) => {
        writeHarnessConfig(sandbox, { testBoundaries: value });
        const res = runDoctorJson(sandbox);
        assert.notEqual(res.status, 0, `Non-object testBoundaries (${label}) must fail doctor`);
        assert.equal(res.report.ok, false);
        assert.ok(
          res.report.diagnostics.some(
            (d) =>
              d.code === "CFG001" &&
              d.file === ".agents/harness.json" &&
              !/Unknown top-level key/i.test(d.message || "") &&
              (d.message || "").includes("testBoundaries")
          ),
          `Expected schema CFG001 for non-object testBoundaries (${label}), got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }
  });

  it("test_unknown_nested_key_in_test_boundaries_fails_doctor_with_cfg001", () => {
    withInitializedSandbox("tst005-cfg-unknown-nested-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          publicEntries: [],
          allowInternal: true,
        },
      });

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "Unknown nested key testBoundaries.allowInternal must fail doctor");
      assert.equal(res.report.ok, false);
      assert.ok(
        res.report.diagnostics.some(
          (d) =>
            d.code === "CFG001" &&
            d.file === ".agents/harness.json" &&
            (d.message || "").includes("allowInternal")
        ),
        `Expected CFG001 mentioning allowInternal, got: ${JSON.stringify(res.report.diagnostics)}`
      );
    });
  });

  it("test_missing_or_invalid_public_entries_fails_doctor_with_cfg001", () => {
    const invalidConfigs = [
      { label: "empty object missing publicEntries", value: {} },
      { label: "only sourceRoots without publicEntries", value: { sourceRoots: ["src"] } },
      { label: "string publicEntries", value: { publicEntries: "src/index.js" } },
      { label: "non-string item in publicEntries", value: { publicEntries: ["src/index.js", 123] } },
      { label: "null publicEntries", value: { publicEntries: null } },
      { label: "object publicEntries", value: { publicEntries: {} } },
    ];

    for (const { label, value } of invalidConfigs) {
      withInitializedSandbox("tst005-cfg-pub-", (sandbox) => {
        writeHarnessConfig(sandbox, { testBoundaries: value });
        const res = runDoctorJson(sandbox);
        assert.notEqual(res.status, 0, `Invalid publicEntries (${label}) must fail doctor`);
        assert.equal(res.report.ok, false);
        assert.ok(
          res.report.diagnostics.some(
            (d) =>
              d.code === "CFG001" &&
              d.file === ".agents/harness.json" &&
              !/Unknown top-level key/i.test(d.message || "") &&
              (d.message || "").includes("publicEntries")
          ),
          `Expected CFG001 mentioning publicEntries for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }
  });

  it("test_invalid_optional_field_types_in_test_boundaries_fail_doctor_with_cfg001", () => {
    const invalidFields = [
      {
        label: "sourceRoots string",
        field: "sourceRoots",
        value: { publicEntries: [], sourceRoots: "src" },
      },
      {
        label: "sourceRoots non-string element",
        field: "sourceRoots",
        value: { publicEntries: [], sourceRoots: [123] },
      },
      {
        label: "exemptFiles string",
        field: "exemptFiles",
        value: { publicEntries: [], exemptFiles: "tests/legacy.test.js" },
      },
      {
        label: "exemptFiles non-string element",
        field: "exemptFiles",
        value: { publicEntries: [], exemptFiles: [false] },
      },
      {
        label: "forbidPrivateSymbols string",
        field: "forbidPrivateSymbols",
        value: { publicEntries: [], forbidPrivateSymbols: "true" },
      },
      {
        label: "forbidPrivateSymbols number",
        field: "forbidPrivateSymbols",
        value: { publicEntries: [], forbidPrivateSymbols: 1 },
      },
    ];

    for (const { label, field, value } of invalidFields) {
      withInitializedSandbox("tst005-cfg-opt-", (sandbox) => {
        writeHarnessConfig(sandbox, { testBoundaries: value });
        const res = runDoctorJson(sandbox);
        assert.notEqual(res.status, 0, `Invalid optional field (${label}) must fail doctor`);
        assert.equal(res.report.ok, false);
        assert.ok(
          res.report.diagnostics.some(
            (d) =>
              d.code === "CFG001" &&
              d.file === ".agents/harness.json" &&
              !/Unknown top-level key/i.test(d.message || "") &&
              (d.message || "").includes(field)
          ),
          `Expected CFG001 mentioning ${field} for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }
  });
});

describe("TestJsTsImportBoundaries", () => {
  it("test_pure_cli_mode_allows_builtins_packages_and_test_helpers", () => {
    withInitializedSandbox("tst005-cli-allow-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          publicEntries: [],
        },
      });
      writeFile(sandbox, "src/foo.js", "export function run() { return true; }\n");
      writeFile(sandbox, "tests/helpers.js", "export function makeFixture() { return { ok: true }; }\n");
      writeFile(
        sandbox,
        "tests/cli_allowed.test.js",
        makeJsTest(
          [
            'import fs from "node:fs";',
            'import chalk from "chalk";',
            'import { makeFixture } from "./helpers.js";',
          ],
          ["assert.ok(Boolean(fs && chalk && makeFixture()));"]
        )
      );

      const res = runDoctorJson(sandbox);
      assert.equal(
        res.status,
        0,
        `Pure CLI mode must allow node builtins, third-party packages, and test-local helpers, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(res.report.ok, true);
      assert.deepEqual(res.report.diagnostics, []);
    });
  });

  it("test_pure_cli_mode_blocks_all_source_root_import_forms_with_tst005", () => {
    const blockedCases = [
      {
        label: "static ESM import",
        imports: ['import { run } from "../src/foo.js";'],
        body: ["assert.ok(run);"],
      },
      {
        label: "dynamic import()",
        imports: [],
        body: ['const mod = await import("../src/foo.js");', "assert.ok(mod);"],
      },
      {
        label: "CommonJS require()",
        imports: ['const { run } = require("../src/foo.js");'],
        body: ["assert.ok(run);"],
      },
      {
        label: "path alias @/foo",
        imports: ['import { run } from "@/foo";'],
        body: ["assert.ok(run);"],
      },
    ];

    for (const { label, imports, body } of blockedCases) {
      withInitializedSandbox("tst005-cli-block-", (sandbox) => {
        writeHarnessConfig(sandbox, {
          testBoundaries: {
            publicEntries: [],
          },
        });
        writeFile(sandbox, "src/foo.js", "export function run() { return true; }\n");
        writeFile(sandbox, "tests/cli_violation.test.js", makeJsTest(imports, body));

        const res = runDoctorJson(sandbox);
        assert.notEqual(
          res.status,
          0,
          `Pure CLI mode must block ${label} from default sourceRoot 'src'`
        );
        assert.equal(res.report.ok, false);
        assert.ok(
          res.report.diagnostics.some(
            (d) => d.code === "TST005" && d.file === "tests/cli_violation.test.js"
          ),
          `Expected TST005 on tests/cli_violation.test.js for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }
  });

  it("test_library_mode_allows_public_entries_and_glob_matches", () => {
    withInitializedSandbox("tst005-lib-allow-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src"],
          publicEntries: ["src/index.js", "src/public/*.ts"],
        },
      });
      writeFile(sandbox, "src/index.js", "export function main() { return 1; }\n");
      writeFile(sandbox, "src/public/api.ts", "export function createApi() { return {}; }\n");
      writeFile(sandbox, "tests/helpers.js", "export function helper() { return 1; }\n");
      writeFile(
        sandbox,
        "tests/library_allowed.test.ts",
        makeJsTest(
          [
            'import fs from "node:fs";',
            'import { helper } from "./helpers.js";',
            'import { main } from "../src/index.js";',
            'import { main as mainNoExt } from "../src/index";',
            'import { main as mainAlias } from "@/index";',
            'import { createApi } from "../src/public/api.ts";',
          ],
          ["assert.ok(Boolean(fs && helper && main && mainNoExt && mainAlias && createApi));"]
        )
      );

      const res = runDoctorJson(sandbox);
      assert.equal(
        res.status,
        0,
        `Library mode must allow declared publicEntries and glob matches, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(res.report.ok, true);
      assert.deepEqual(res.report.diagnostics, []);
    });
  });

  it("test_library_mode_blocks_internal_non_exact_and_dynamic_imports_with_tst005", () => {
    const blockedCases = [
      {
        label: "internal module ../src/internal.js",
        imports: ['import { x } from "../src/internal.js";'],
        body: ["assert.ok(x);"],
      },
      {
        label: "prefix-similar ../src/index-helper.js (must not prefix-match src/index.js)",
        imports: ['import { x } from "../src/index-helper.js";'],
        body: ["assert.ok(x);"],
      },
      {
        label: "nested internal ../src/sub/deep.js",
        imports: ['import { x } from "../src/sub/deep.js";'],
        body: ["assert.ok(x);"],
      },
      {
        label: "alias internal @/internal",
        imports: ['import { x } from "@/internal";'],
        body: ["assert.ok(x);"],
      },
      {
        label: "dynamic import ../src/secret.js",
        imports: [],
        body: ['const mod = await import("../src/secret.js");', "assert.ok(mod);"],
      },
      {
        label: "CommonJS require ../src/secret.js",
        imports: ['const mod = require("../src/secret.js");'],
        body: ["assert.ok(mod);"],
      },
    ];

    for (const { label, imports, body } of blockedCases) {
      withInitializedSandbox("tst005-lib-block-", (sandbox) => {
        writeHarnessConfig(sandbox, {
          testBoundaries: {
            sourceRoots: ["src"],
            publicEntries: ["src/index.js", "src/public/*.ts"],
          },
        });
        writeFile(sandbox, "src/index.js", "export const main = 1;\n");
        writeFile(sandbox, "src/public/api.ts", "export const api = 1;\n");
        writeFile(sandbox, "src/internal.js", "export const x = 1;\n");
        writeFile(sandbox, "src/index-helper.js", "export const x = 2;\n");
        writeFile(sandbox, "src/sub/deep.js", "export const x = 3;\n");
        writeFile(sandbox, "src/secret.js", "export const x = 4;\n");
        writeFile(sandbox, "tests/library_violation.test.js", makeJsTest(imports, body));

        const res = runDoctorJson(sandbox);
        assert.notEqual(res.status, 0, `Library mode must block ${label} with TST005`);
        assert.equal(res.report.ok, false);
        assert.ok(
          res.report.diagnostics.some(
            (d) => d.code === "TST005" && d.file === "tests/library_violation.test.js"
          ),
          `Expected TST005 on tests/library_violation.test.js for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }
  });

  it("test_nested_test_directory_resolves_relative_source_imports_accurately", () => {
    withInitializedSandbox("tst005-nested-test-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src"],
          publicEntries: ["src/index.js"],
        },
      });
      writeFile(sandbox, "src/index.js", "export const main = 1;\n");
      writeFile(sandbox, "src/internal.js", "export const secret = 2;\n");
      writeFile(sandbox, "tests/helpers.js", "export const helper = 3;\n");

      // Nested test importing allowed public entry and parent test helper passes
      writeFile(
        sandbox,
        "tests/unit/nested_allowed.test.js",
        makeJsTest(
          [
            'import { helper } from "../helpers.js";',
            'import { main } from "../../src/index.js";',
          ],
          ["assert.ok(helper && main);"]
        )
      );
      const allowed = runDoctorJson(sandbox);
      assert.equal(
        allowed.status,
        0,
        `Nested test importing ../../src/index.js and ../helpers.js must pass, got: ${JSON.stringify(allowed.report.diagnostics)}`
      );

      // Nested test importing internal module via ../../src/internal.js fails TST005
      writeFile(
        sandbox,
        "tests/unit/nested_blocked.test.js",
        makeJsTest(['import { secret } from "../../src/internal.js";'], ["assert.ok(secret);"])
      );
      const blocked = runDoctorJson(sandbox);
      assert.notEqual(blocked.status, 0, "Nested test importing ../../src/internal.js must fail TST005");
      assert.ok(
        blocked.report.diagnostics.some(
          (d) => d.code === "TST005" && d.file === "tests/unit/nested_blocked.test.js"
        ),
        `Expected TST005 on tests/unit/nested_blocked.test.js, got: ${JSON.stringify(blocked.report.diagnostics)}`
      );
    });
  });

  it("test_comments_and_string_literals_do_not_trigger_tst005_false_positives", () => {
    withInitializedSandbox("tst005-js-comments-strings-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src"],
          publicEntries: [],
        },
      });
      writeFile(sandbox, "src/internal.js", "export const x = 1;\n");
      writeFile(
        sandbox,
        "tests/comments_and_strings.test.js",
        makeJsTest(
          [
            '// import { x } from "../src/internal.js";',
            '/* import { y } from "../src/internal.js"; const z = require("../src/internal.js"); */',
          ],
          [
            `const single = 'import "../src/internal.js"';`,
            `const dbl = "import { x } from '../src/internal.js'";`,
            'const tpl = `const mod = require("../src/internal.js")`;',
            '// const dyn = await import("../src/internal.js");',
            "assert.ok(single.length > 0 && dbl.length > 0 && tpl.length > 0);",
          ]
        )
      );

      const res = runDoctorJson(sandbox);
      assert.equal(
        res.status,
        0,
        `Comments and string literals must not trigger TST005 false positives, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(res.report.ok, true);
      assert.deepEqual(res.report.diagnostics, []);
    });
  });

  it("test_private_symbols_and_private_modules_fail_tst005_by_default", () => {
    const privateCases = [
      {
        label: "named private symbol import from allowed entry",
        imports: ['import { _secretHelper } from "../src/index.js";'],
        body: ["assert.ok(_secretHelper);"],
      },
      {
        label: "aliased private symbol import from allowed entry",
        imports: ['import { _raw as aliased } from "../src/index.js";'],
        body: ["assert.ok(aliased);"],
      },
      {
        label: "multi-line named import with private symbol",
        imports: [
          "import {",
          "  publicFn,",
          "  _secretHelper,",
          '} from "../src/index.js";',
        ],
        body: ["assert.ok(publicFn && _secretHelper);"],
      },
      {
        label: "CJS destructured private symbol from allowed entry",
        imports: ['const { _secret } = require("../src/index.js");'],
        body: ["assert.ok(_secret);"],
      },
      {
        label: "private module segment matched by glob src/*.js",
        imports: ['import { helper } from "../src/_internal.js";'],
        body: ["assert.ok(helper);"],
      },
    ];

    for (const { label, imports, body } of privateCases) {
      withInitializedSandbox("tst005-js-private-", (sandbox) => {
        // Omit forbidPrivateSymbols to confirm default is true
        writeHarnessConfig(sandbox, {
          testBoundaries: {
            sourceRoots: ["src"],
            publicEntries: ["src/index.js", "src/*.js"],
          },
        });
        writeFile(
          sandbox,
          "src/index.js",
          "export const publicFn = () => 1;\nexport const _secretHelper = () => 2;\nexport const _raw = 3;\nexport const _secret = 4;\n"
        );
        writeFile(sandbox, "src/_internal.js", "export const helper = () => 5;\n");
        writeFile(sandbox, "tests/private_access.test.js", makeJsTest(imports, body));

        const res = runDoctorJson(sandbox);
        assert.notEqual(
          res.status,
          0,
          `Default forbidPrivateSymbols:true must block ${label} with TST005`
        );
        assert.equal(res.report.ok, false);
        assert.ok(
          res.report.diagnostics.some(
            (d) => d.code === "TST005" && d.file === "tests/private_access.test.js"
          ),
          `Expected TST005 on tests/private_access.test.js for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }
  });

  it("test_forbid_private_symbols_false_allows_private_exports_from_public_entry", () => {
    withInitializedSandbox("tst005-js-private-off-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src"],
          publicEntries: ["src/index.js"],
          forbidPrivateSymbols: false,
        },
      });
      writeFile(
        sandbox,
        "src/index.js",
        "export const _secretHelper = () => 1;\nexport const _raw = 2;\nexport const _secret = 3;\n"
      );
      writeFile(
        sandbox,
        "tests/private_allowed.test.js",
        makeJsTest(
          [
            'import { _secretHelper, _raw as aliased } from "../src/index.js";',
            'const { _secret } = require("../src/index.js");',
          ],
          ["assert.ok(_secretHelper && aliased && _secret);"]
        )
      );

      const res = runDoctorJson(sandbox);
      assert.equal(
        res.status,
        0,
        `forbidPrivateSymbols:false must allow private symbols from allowed public entry, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(res.report.ok, true);
      assert.deepEqual(res.report.diagnostics, []);
    });
  });

  it("test_external_underscore_default_import_is_never_flagged_by_tst005", () => {
    withInitializedSandbox("tst005-lodash-underscore-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src"],
          publicEntries: [],
          forbidPrivateSymbols: true,
        },
      });
      writeFile(
        sandbox,
        "tests/external_lodash.test.js",
        makeJsTest(['import _ from "lodash";'], ["assert.ok(Boolean(_));"])
      );

      const res = runDoctorJson(sandbox);
      assert.equal(
        res.status,
        0,
        `External default import 'import _ from "lodash"' must never trigger TST005, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(res.report.ok, true);
      assert.deepEqual(res.report.diagnostics, []);
    });
  });
});

describe("TestPythonImportBoundaries", () => {
  it("test_python_public_entries_stdlib_third_party_and_fixtures_pass_across_layouts", () => {
    const layouts = [
      {
        label: "src layout with dotted module publicEntries",
        rootDir: "src/mypkg",
        config: {
          testBoundaries: {
            sourceRoots: ["src/mypkg"],
            publicEntries: ["mypkg", "mypkg.api"],
          },
        },
      },
      {
        label: "src layout with file-path publicEntries",
        rootDir: "src/mypkg",
        config: {
          testBoundaries: {
            sourceRoots: ["src/mypkg"],
            publicEntries: ["src/mypkg/__init__.py", "src/mypkg/api.py"],
          },
        },
      },
      {
        label: "flat layout with dotted module publicEntries",
        rootDir: "mypkg",
        config: {
          rootAllowlist: ["mypkg"],
          testBoundaries: {
            sourceRoots: ["mypkg"],
            publicEntries: ["mypkg", "mypkg.api"],
          },
        },
      },
    ];

    for (const { label, rootDir, config } of layouts) {
      withInitializedSandbox("tst005-py-allow-", (sandbox) => {
        writeHarnessConfig(sandbox, config);
        seedPythonPackageFiles(sandbox, rootDir);
        writeFile(
          sandbox,
          "tests/test_client.py",
          makePyTest([
            "import os",
            "import pytest",
            "import mypkg",
            "from mypkg import Client",
            "from mypkg.api import run",
            "from tests.fixtures import helper",
          ])
        );

        const res = runDoctorJson(sandbox);
        assert.equal(
          res.status,
          0,
          `Python public imports must pass for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
        assert.equal(res.report.ok, true);
        assert.deepEqual(res.report.diagnostics, []);
      });
    }
  });

  it("test_python_internal_submodule_imports_fail_with_tst005_across_layouts", () => {
    const layouts = [
      {
        label: "src layout dotted publicEntries",
        rootDir: "src/mypkg",
        config: {
          testBoundaries: {
            sourceRoots: ["src/mypkg"],
            publicEntries: ["mypkg", "mypkg.api"],
          },
        },
      },
      {
        label: "src layout file-path publicEntries",
        rootDir: "src/mypkg",
        config: {
          testBoundaries: {
            sourceRoots: ["src/mypkg"],
            publicEntries: ["src/mypkg/__init__.py", "src/mypkg/api.py"],
          },
        },
      },
      {
        label: "flat layout dotted publicEntries",
        rootDir: "mypkg",
        config: {
          rootAllowlist: ["mypkg"],
          testBoundaries: {
            sourceRoots: ["mypkg"],
            publicEntries: ["mypkg", "mypkg.api"],
          },
        },
      },
    ];

    const blockedImports = [
      { label: "import mypkg.internal", lines: ["import mypkg.internal"] },
      { label: "from mypkg.internal import parser", lines: ["from mypkg.internal import parser"] },
      { label: "from mypkg.core.db import Engine", lines: ["from mypkg.core.db import Engine"] },
    ];

    for (const layout of layouts) {
      for (const imp of blockedImports) {
        withInitializedSandbox("tst005-py-block-", (sandbox) => {
          writeHarnessConfig(sandbox, layout.config);
          seedPythonPackageFiles(sandbox, layout.rootDir);
          writeFile(sandbox, "tests/test_client.py", makePyTest(imp.lines));

          const res = runDoctorJson(sandbox);
          assert.notEqual(
            res.status,
            0,
            `Expected '${imp.label}' to fail TST005 under ${layout.label}`
          );
          assert.equal(res.report.ok, false);
          assert.ok(
            res.report.diagnostics.some(
              (d) => d.code === "TST005" && d.file === "tests/test_client.py"
            ),
            `Expected TST005 on tests/test_client.py for '${imp.label}' (${layout.label}), got: ${JSON.stringify(res.report.diagnostics)}`
          );
        });
      }
    }
  });

  it("test_python_comments_and_strings_do_not_trigger_tst005_false_positives", () => {
    withInitializedSandbox("tst005-py-comments-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src/mypkg"],
          publicEntries: ["mypkg"],
        },
      });
      seedPythonPackageFiles(sandbox, "src/mypkg");
      writeFile(
        sandbox,
        "tests/test_client.py",
        makePyTest(
          [
            "# import mypkg.internal",
            "# from mypkg.core.db import Engine",
            "from mypkg import Client",
          ],
          [
            'sample = "from mypkg.internal import parser"',
            "assert len(sample) > 0",
          ]
        )
      );

      const res = runDoctorJson(sandbox);
      assert.equal(
        res.status,
        0,
        `Python comments and strings must not trigger TST005, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(res.report.ok, true);
      assert.deepEqual(res.report.diagnostics, []);
    });
  });

  it("test_python_private_symbols_and_private_modules_fail_tst005_while_dunder_exports_pass", () => {
    const blockedCases = [
      {
        label: "single-line private symbol import",
        lines: ["from mypkg import _private_fn"],
      },
      {
        label: "multi-line parenthesized import with private symbol",
        lines: ["from mypkg import (", "    Client,", "    _hidden,", ")"],
      },
      {
        label: "private module import mypkg._internal",
        lines: ["import mypkg._internal"],
      },
      {
        label: "private module from mypkg._internal import x",
        lines: ["from mypkg._internal import x"],
      },
    ];

    for (const { label, lines } of blockedCases) {
      withInitializedSandbox("tst005-py-priv-", (sandbox) => {
        writeHarnessConfig(sandbox, {
          testBoundaries: {
            sourceRoots: ["src/mypkg"],
            publicEntries: ["mypkg", "mypkg.api"],
            forbidPrivateSymbols: true,
          },
        });
        seedPythonPackageFiles(sandbox, "src/mypkg");
        writeFile(sandbox, "tests/test_client.py", makePyTest(lines));

        const res = runDoctorJson(sandbox);
        assert.notEqual(res.status, 0, `Python ${label} must fail TST005`);
        assert.equal(res.report.ok, false);
        assert.ok(
          res.report.diagnostics.some(
            (d) => d.code === "TST005" && d.file === "tests/test_client.py"
          ),
          `Expected TST005 on tests/test_client.py for ${label}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      });
    }

    // Dunder exports like __version__ MUST be allowed
    withInitializedSandbox("tst005-py-dunder-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src/mypkg"],
          publicEntries: ["mypkg", "mypkg.api"],
          forbidPrivateSymbols: true,
        },
      });
      seedPythonPackageFiles(sandbox, "src/mypkg");
      writeFile(
        sandbox,
        "tests/test_version.py",
        makePyTest(["from mypkg import __version__", "from mypkg import Client, __version__"])
      );

      const res = runDoctorJson(sandbox);
      assert.equal(
        res.status,
        0,
        `Python dunder export 'from mypkg import __version__' must be allowed, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(res.report.ok, true);
      assert.deepEqual(res.report.diagnostics, []);
    });
  });

  it("test_python_forbid_private_symbols_false_allows_private_symbol_from_public_entry", () => {
    withInitializedSandbox("tst005-py-priv-off-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src/mypkg"],
          publicEntries: ["mypkg"],
          forbidPrivateSymbols: false,
        },
      });
      seedPythonPackageFiles(sandbox, "src/mypkg");
      writeFile(sandbox, "tests/test_client.py", makePyTest(["from mypkg import _private_fn"]));

      const res = runDoctorJson(sandbox);
      assert.equal(
        res.status,
        0,
        `Python forbidPrivateSymbols:false must allow private symbol from public entry, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(res.report.ok, true);
      assert.deepEqual(res.report.diagnostics, []);
    });
  });
});

describe("TestBoundaryEscapeHatches", () => {
  it("test_exempt_files_exact_path_and_glob_bypass_tst005", () => {
    withInitializedSandbox("tst005-exempt-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src"],
          publicEntries: ["src/index.js"],
          exemptFiles: ["tests/legacy.test.js", "tests/legacy_*.test.js"],
        },
      });
      writeFile(sandbox, "src/index.js", "export const main = 1;\n");
      writeFile(sandbox, "src/internal.js", "export const secret = 2;\n");

      const internalImportTest = makeJsTest(
        ['import { secret } from "../src/internal.js";'],
        ["assert.equal(secret, 2);"]
      );
      writeFile(sandbox, "tests/legacy.test.js", internalImportTest);
      writeFile(sandbox, "tests/legacy_auth.test.js", internalImportTest);

      // Both exact-match and glob-match exempt files pass cleanly
      const exemptOnly = runDoctorJson(sandbox);
      assert.equal(
        exemptOnly.status,
        0,
        `Exact and glob exemptFiles must bypass TST005, got: ${JSON.stringify(exemptOnly.report.diagnostics)}`
      );
      assert.equal(exemptOnly.report.ok, true);
      assert.deepEqual(exemptOnly.report.diagnostics, []);

      // Adding a non-exempt test file triggers TST005 ONLY on that non-exempt file
      writeFile(sandbox, "tests/regular.test.js", internalImportTest);
      const withNonExempt = runDoctorJson(sandbox);
      assert.notEqual(withNonExempt.status, 0, "Non-exempt test file must still fail TST005");
      const tst005Files = withNonExempt.report.diagnostics
        .filter((d) => d.code === "TST005")
        .map((d) => d.file);
      assert.deepEqual(
        tst005Files,
        ["tests/regular.test.js"],
        `Expected TST005 only on tests/regular.test.js, got: ${JSON.stringify(withNonExempt.report.diagnostics)}`
      );
    });
  });

  it("test_reasoned_harness_ignore_comment_suppresses_tst005_in_js_and_python", () => {
    withInitializedSandbox("tst005-ignore-valid-js-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src"],
          publicEntries: ["src/index.js"],
        },
      });
      writeFile(sandbox, "src/index.js", "export const main = 1;\n");
      writeFile(sandbox, "src/internal.js", "export const secret = 2;\n");

      writeFile(
        sandbox,
        "tests/suppressed.test.js",
        makeJsTest(
          ['import { secret } from "../src/internal.js";'],
          ["assert.equal(secret, 2);"],
          ["// harness-ignore TST005: legacy internal contract"]
        )
      );

      const res = runDoctorJson(sandbox);
      assert.equal(
        res.status,
        0,
        `Reasoned JS harness-ignore TST005 comment must suppress TST005 without SUP001, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(res.report.ok, true);
      assert.deepEqual(res.report.diagnostics, []);
    });

    withInitializedSandbox("tst005-ignore-valid-py-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src/mypkg"],
          publicEntries: ["mypkg"],
        },
      });
      seedPythonPackageFiles(sandbox, "src/mypkg");

      writeFile(
        sandbox,
        "tests/test_suppressed.py",
        makePyTest(
          ["from mypkg.internal import parser"],
          ["assert True"],
          ["# harness-ignore TST005: legacy internal contract"]
        )
      );

      const res = runDoctorJson(sandbox);
      assert.equal(
        res.status,
        0,
        `Reasoned Python harness-ignore TST005 comment must suppress TST005 without SUP001, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.equal(res.report.ok, true);
      assert.deepEqual(res.report.diagnostics, []);
    });
  });

  it("test_unreasoned_harness_ignore_tst005_emits_sup001_and_does_not_suppress", () => {
    withInitializedSandbox("tst005-ignore-unreasoned-js-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src"],
          publicEntries: ["src/index.js"],
        },
      });
      writeFile(sandbox, "src/index.js", "export const main = 1;\n");
      writeFile(sandbox, "src/internal.js", "export const secret = 2;\n");
      writeFile(
        sandbox,
        "tests/bad_ignore.test.js",
        makeJsTest(
          ['import { secret } from "../src/internal.js";'],
          ["assert.equal(secret, 2);"],
          ["// harness-ignore TST005"]
        )
      );

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "Unreasoned harness-ignore TST005 must fail doctor");
      assert.equal(res.report.ok, false);
      assert.ok(
        res.report.diagnostics.some(
          (d) => d.code === "SUP001" && d.file === "tests/bad_ignore.test.js"
        ),
        `Expected SUP001 on tests/bad_ignore.test.js, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.ok(
        res.report.diagnostics.some(
          (d) => d.code === "TST005" && d.file === "tests/bad_ignore.test.js"
        ),
        `Expected unreasoned comment not to suppress TST005 on tests/bad_ignore.test.js, got: ${JSON.stringify(res.report.diagnostics)}`
      );
    });

    withInitializedSandbox("tst005-ignore-unreasoned-py-", (sandbox) => {
      writeHarnessConfig(sandbox, {
        testBoundaries: {
          sourceRoots: ["src/mypkg"],
          publicEntries: ["mypkg"],
        },
      });
      seedPythonPackageFiles(sandbox, "src/mypkg");
      writeFile(
        sandbox,
        "tests/test_bad_ignore.py",
        makePyTest(
          ["from mypkg.internal import parser"],
          ["assert True"],
          ["# harness-ignore TST005"]
        )
      );

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "Unreasoned Python harness-ignore TST005 must fail doctor");
      assert.equal(res.report.ok, false);
      assert.ok(
        res.report.diagnostics.some(
          (d) => d.code === "SUP001" && d.file === "tests/test_bad_ignore.py"
        ),
        `Expected SUP001 on tests/test_bad_ignore.py, got: ${JSON.stringify(res.report.diagnostics)}`
      );
      assert.ok(
        res.report.diagnostics.some(
          (d) => d.code === "TST005" && d.file === "tests/test_bad_ignore.py"
        ),
        `Expected unreasoned comment not to suppress TST005 on tests/test_bad_ignore.py, got: ${JSON.stringify(res.report.diagnostics)}`
      );
    });
  });
});

describe("TestRepoDogfoodingBoundaries", () => {
  it("test_repo_harness_config_declares_strict_pure_blackbox_test_boundaries", () => {
    const configPath = path.join(REPO_ROOT, ".agents", "harness.json");
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.ok(
      cfg.testBoundaries && typeof cfg.testBoundaries === "object" && !Array.isArray(cfg.testBoundaries),
      `Expected repo .agents/harness.json to declare testBoundaries object, got: ${JSON.stringify(cfg.testBoundaries)}`
    );
    assert.deepEqual(cfg.testBoundaries.sourceRoots, ["src"]);
    assert.deepEqual(cfg.testBoundaries.publicEntries, []);
    assert.equal(cfg.testBoundaries.forbidPrivateSymbols, true);
  });

  it("test_repo_real_config_blocks_all_src_imports_and_allows_cli_blackbox_in_sandbox", () => {
    const realConfigText = fs.readFileSync(
      path.join(REPO_ROOT, ".agents", "harness.json"),
      "utf8"
    );

    withInitializedSandbox("tst005-dogfood-allow-", (sandbox) => {
      writeFile(sandbox, ".agents/harness.json", realConfigText);
      writeFile(sandbox, "tests/helpers.js", "export function helper() { return true; }\n");
      writeFile(
        sandbox,
        "tests/cli_blackbox.test.js",
        makeJsTest(
          [
            'import { spawnSync } from "node:child_process";',
            'import { helper } from "./helpers.js";',
          ],
          [
            'const res = spawnSync(process.execPath, ["bin/harness.js", "--help"], { encoding: "utf8", timeout: 15000 });',
            "assert.ok(helper() && res !== null);",
          ]
        )
      );

      const allowed = runDoctorJson(sandbox);
      assert.equal(
        allowed.status,
        0,
        `Repo's real .agents/harness.json must allow black-box CLI spawnSync + node:test + ./helpers.js, got: ${JSON.stringify(allowed.report.diagnostics)}`
      );
      assert.equal(allowed.report.ok, true);
      assert.deepEqual(allowed.report.diagnostics, []);
    });

    for (const blockedTarget of ["src/watch.js", "src/hook-tools.js", "src/doctor.js", "src/clean.js"]) {
      withInitializedSandbox("tst005-dogfood-block-", (sandbox) => {
        writeFile(sandbox, ".agents/harness.json", realConfigText);
        writeFile(sandbox, blockedTarget, "export function internalEntry() { return 0; }\n");
        writeFile(
          sandbox,
          "tests/internal_access.test.js",
          makeJsTest(
            [`import { internalEntry } from "../${blockedTarget}";`],
            ["assert.ok(internalEntry);"]
          )
        );

        const blocked = runDoctorJson(sandbox);
        assert.notEqual(
          blocked.status,
          0,
          `Repo's real .agents/harness.json must block importing ../${blockedTarget} in tests`
        );
        assert.equal(blocked.report.ok, false);
        assert.ok(
          blocked.report.diagnostics.some(
            (d) => d.code === "TST005" && d.file === "tests/internal_access.test.js"
          ),
          `Expected TST005 when importing ../${blockedTarget} under repo's real config, got: ${JSON.stringify(blocked.report.diagnostics)}`
        );
      });
    }
  });
});
