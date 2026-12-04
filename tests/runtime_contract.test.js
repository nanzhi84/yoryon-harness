import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "bin", "harness.js");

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

function runDoctorJson(cwd) {
  const res = runCli(cwd, ["doctor", "--json"]);
  assert.ok(res.stdout.trim().length > 0, `Expected JSON stdout from doctor, stderr: ${res.stderr}`);
  return {
    status: res.status,
    stderr: res.stderr,
    report: JSON.parse(res.stdout),
  };
}

function collectJsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(fullPath));
    } else if (entry.isFile() && /\.(?:js|mjs)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function tokenizeJs(source) {
  const tokens = [];
  const regexAllowedAfter = new Set([
    "(",
    "[",
    "{",
    ",",
    ";",
    ":",
    "=",
    "!",
    "?",
    "&",
    "|",
    "^",
    "~",
    "+",
    "-",
    "*",
    "%",
    "<",
    ">",
    "return",
    "throw",
    "case",
    "typeof",
    "void",
    "delete",
    "in",
    "of",
    "instanceof",
    "await",
    "yield",
    "else",
    "do",
  ]);
  const templateBraceDepths = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    // Whitespace
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Shebang at start of file
    if (i === 0 && ch === "#" && next === "!") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }

    // Single-line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }

    // Multi-line comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }

    // String literals (' or ")
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let val = "";
      i += 1;
      while (i < source.length && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < source.length) {
          val += source[i + 1];
          i += 2;
        } else {
          val += source[i];
          i += 1;
        }
      }
      i += 1;
      tokens.push({ type: "string", value: val });
      continue;
    }

    // Template literal start or continuation after }
    if (ch === "`" || (ch === "}" && templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === 0)) {
      let val = "";
      const isContinuation = ch === "}";
      if (isContinuation) {
        templateBraceDepths.pop();
      }
      i += 1;
      let hasExpr = false;
      while (i < source.length) {
        if (source[i] === "\\" && i + 1 < source.length) {
          val += source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === "$" && source[i + 1] === "{") {
          hasExpr = true;
          templateBraceDepths.push(0);
          i += 2;
          break;
        }
        if (source[i] === "`") {
          i += 1;
          break;
        }
        val += source[i];
        i += 1;
      }
      tokens.push({ type: hasExpr || isContinuation ? "template" : "string", value: val });
      continue;
    }

    // Track nested braces inside template expressions
    if (ch === "{" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] += 1;
      tokens.push({ type: "punct", value: ch });
      i += 1;
      continue;
    }
    if (ch === "}" && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] -= 1;
      tokens.push({ type: "punct", value: ch });
      i += 1;
      continue;
    }

    // Regex literal
    if (ch === "/") {
      const prev = tokens[tokens.length - 1];
      const canStartRegex =
        !prev ||
        (prev.type === "punct" && regexAllowedAfter.has(prev.value)) ||
        (prev.type === "ident" && regexAllowedAfter.has(prev.value));
      if (canStartRegex) {
        i += 1;
        let inCharClass = false;
        while (i < source.length) {
          if (source[i] === "\\" && i + 1 < source.length) {
            i += 2;
            continue;
          }
          if (source[i] === "[") {
            inCharClass = true;
            i += 1;
            continue;
          }
          if (source[i] === "]") {
            inCharClass = false;
            i += 1;
            continue;
          }
          if (source[i] === "/" && !inCharClass) {
            i += 1;
            while (i < source.length && /[a-z]/i.test(source[i])) i += 1;
            break;
          }
          i += 1;
        }
        tokens.push({ type: "regex", value: "//" });
        continue;
      }
    }

    // Identifier
    if (/[A-Za-z_$]/.test(ch)) {
      let ident = ch;
      i += 1;
      while (i < source.length && /[A-Za-z0-9_$]/.test(source[i])) {
        ident += source[i];
        i += 1;
      }
      tokens.push({ type: "ident", value: ident });
      continue;
    }

    // Number
    if (/[0-9]/.test(ch)) {
      let num = ch;
      i += 1;
      while (i < source.length && /[0-9a-zA-Z._]/.test(source[i])) {
        num += source[i];
        i += 1;
      }
      tokens.push({ type: "number", value: num });
      continue;
    }

    tokens.push({ type: "punct", value: ch });
    i += 1;
  }

  return tokens;
}

function extractModuleImportSpecifiers(source) {
  const tokens = tokenizeJs(source);
  const specifiers = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    if (prev && prev.type === "punct" && prev.value === ".") continue;

    if (tok.type === "ident" && tok.value === "import") {
      const next = tokens[i + 1];
      if (!next) continue;

      // Dynamic import("specifier")
      if (next.type === "punct" && next.value === "(") {
        const arg = tokens[i + 2];
        if (arg && arg.type === "string") {
          specifiers.push(arg.value);
        }
        continue;
      }

      // Side-effect import "specifier"
      if (next.type === "string") {
        specifiers.push(next.value);
        continue;
      }

      // import.meta
      if (next.type === "punct" && next.value === ".") {
        continue;
      }

      // Static import ... from "specifier"
      for (let j = i + 1; j < tokens.length; j += 1) {
        if (tokens[j].type === "punct" && tokens[j].value === ";") break;
        if (tokens[j].type === "ident" && tokens[j].value === "from" && tokens[j + 1]?.type === "string") {
          specifiers.push(tokens[j + 1].value);
          break;
        }
      }
    } else if (tok.type === "ident" && tok.value === "export") {
      const next = tokens[i + 1];
      if (!next) continue;
      if (next.type === "punct" && (next.value === "{" || next.value === "*")) {
        for (let j = i + 1; j < tokens.length; j += 1) {
          if (tokens[j].type === "punct" && tokens[j].value === ";") break;
          if (tokens[j].type === "ident" && tokens[j].value === "from" && tokens[j + 1]?.type === "string") {
            specifiers.push(tokens[j + 1].value);
            break;
          }
          if (tokens[j].type === "punct" && tokens[j].value === "}") {
            if (tokens[j + 1]?.type === "ident" && tokens[j + 1].value === "from" && tokens[j + 2]?.type === "string") {
              specifiers.push(tokens[j + 2].value);
            }
            break;
          }
        }
      }
    }
  }

  return specifiers;
}

function initDogfoodSandbox(prefix) {
  fs.mkdirSync(path.join(REPO_ROOT, "work"), { recursive: true });
  const sandbox = fs.mkdtempSync(path.join(REPO_ROOT, "work", prefix));
  const initRes = runCli(sandbox, ["init"]);
  assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);
  fs.mkdirSync(path.join(sandbox, ".agents"), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, ".agents", "harness.json"),
    path.join(sandbox, ".agents", "harness.json")
  );
  return sandbox;
}

describe("TestRuntimeDependencyContract", () => {
  it("test_package_manifest_enforces_esm_engine_and_zero_runtime_dependencies", () => {
    const pkgPath = path.join(REPO_ROOT, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

    assert.equal(pkg.type, "module", 'package.json must set "type": "module"');
    assert.equal(typeof pkg.engines?.node, "string", "package.json must declare engines.node");
    const nodeRangeMatch = pkg.engines.node.match(/^>=\s*(\d+)(?:\.\d+\.\d+)?$/);
    assert.ok(
      nodeRangeMatch && Number(nodeRangeMatch[1]) >= 18,
      `engines.node must require Node >=18, got: ${JSON.stringify(pkg.engines?.node)}`
    );

    for (const depField of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      const deps = pkg[depField];
      assert.equal(
        deps === undefined || Object.keys(deps).length === 0,
        true,
        `package.json must declare zero ${depField}, found: ${JSON.stringify(deps)}`
      );
    }
  });

  it("test_all_cli_and_source_imports_use_only_builtin_or_relative_specifiers", () => {
    const binFiles = collectJsFiles(path.join(REPO_ROOT, "bin"));
    const srcFiles = collectJsFiles(path.join(REPO_ROOT, "src"));
    assert.ok(binFiles.length > 0, "Expected at least one JS file in bin/");
    assert.ok(srcFiles.length > 0, "Expected at least one JS file in src/");

    const allFiles = [...binFiles, ...srcFiles];
    let totalImports = 0;
    const violations = [];

    for (const filePath of allFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      const specifiers = extractModuleImportSpecifiers(content);
      totalImports += specifiers.length;
      for (const spec of specifiers) {
        if (!/^(?:node:|\.\.?\/)/.test(spec)) {
          violations.push(`${path.relative(REPO_ROOT, filePath)} -> ${spec}`);
        }
      }
    }

    assert.ok(totalImports > 0, "Expected to inspect at least one module import across bin/ and src/");
    assert.deepEqual(
      violations,
      [],
      `Found non-builtin, non-relative imports violating zero-dependency contract: ${violations.join(", ")}`
    );
  });
});

describe("TestRepoDogfoodingConfig", () => {
  it("test_repo_config_declares_allowlist_and_architecture_rules_without_locking_agents_md", () => {
    const configPath = path.join(REPO_ROOT, ".agents", "harness.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

    assert.ok(Array.isArray(config.rootAllowlist), "rootAllowlist must be an array");
    assert.ok(config.rootAllowlist.includes(".github"), 'rootAllowlist must include ".github"');
    assert.ok(config.rootAllowlist.includes("templates"), 'rootAllowlist must include "templates"');

    assert.equal(
      config.protectedPaths,
      undefined,
      `This repo must not lock AGENTS.md via protectedPaths, got: ${JSON.stringify(config.protectedPaths)}`
    );

    assert.ok(
      Array.isArray(config.architecture?.coreCleanliness) &&
        config.architecture.coreCleanliness.length > 0,
      "architecture.coreCleanliness must be configured in .agents/harness.json"
    );
    assert.ok(
      Array.isArray(config.architecture?.layers) && config.architecture.layers.length > 0,
      "architecture.layers must be configured in .agents/harness.json"
    );
  });

  it("test_repo_config_forbids_filesystem_import_in_cli_entrypoint_via_ast002", () => {
    const sandbox = initDogfoodSandbox("dogfood-ast002-");
    try {
      fs.mkdirSync(path.join(sandbox, "bin"), { recursive: true });
      fs.writeFileSync(
        path.join(sandbox, "bin", "harness.js"),
        'import fs from "node:fs";\nexport const read = () => fs;\n',
        "utf8"
      );

      const violation = runDoctorJson(sandbox);
      assert.ok(
        violation.report.diagnostics.some(
          (d) => d.code === "AST002" && d.file === "bin/harness.js"
        ),
        `Expected AST002 when bin/harness.js imports node:fs under repo .agents/harness.json, got: ${JSON.stringify(violation.report.diagnostics)}`
      );

      fs.writeFileSync(
        path.join(sandbox, "bin", "harness.js"),
        'import path from "node:path";\nexport const sep = () => path.sep;\n',
        "utf8"
      );

      const clean = runDoctorJson(sandbox);
      assert.equal(
        clean.report.diagnostics.some((d) => d.code === "AST002" && d.file === "bin/harness.js"),
        false,
        `Expected clean bin/harness.js without node:fs to pass AST002, got: ${JSON.stringify(clean.report.diagnostics)}`
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("test_repo_config_isolates_leaf_modules_and_allows_shared_helper_via_ast001", () => {
    const sandbox = initDogfoodSandbox("dogfood-ast001-");
    try {
      fs.mkdirSync(path.join(sandbox, "bin"), { recursive: true });
      fs.mkdirSync(path.join(sandbox, "src"), { recursive: true });

      const leafModules = ["src/clean.js", "src/doctor.js", "src/scaffold.js", "src/hook-script.js"];

      const writeCleanFixtures = () => {
        fs.writeFileSync(path.join(sandbox, "bin", "harness.js"), "export const main = () => {};\n", "utf8");
        fs.writeFileSync(path.join(sandbox, "src", "hook.js"), "export const runHook = () => {};\n", "utf8");
        fs.writeFileSync(path.join(sandbox, "src", "init.js"), "export const runInit = () => {};\n", "utf8");
        fs.writeFileSync(path.join(sandbox, "src", "glob.js"), "export const match = () => true;\n", "utf8");
        for (const leaf of leafModules) {
          fs.writeFileSync(
            path.join(sandbox, leaf),
            'import { match } from "./glob.js";\nexport const ok = () => match();\n',
            "utf8"
          );
        }
      };

      // 1. Leaf modules importing a new shared helper like src/glob.js must PASS AST001
      writeCleanFixtures();
      const sharedHelperRes = runDoctorJson(sandbox);
      assert.equal(
        sharedHelperRes.report.diagnostics.some((d) => d.code === "AST001"),
        false,
        `Expected leaf modules importing new shared helper src/glob.js to pass AST001, got: ${JSON.stringify(sharedHelperRes.report.diagnostics)}`
      );

      // 2. src/clean.js importing src/doctor.js must FAIL AST001
      fs.writeFileSync(
        path.join(sandbox, "src", "clean.js"),
        'import { ok } from "./doctor.js";\nexport const clean = () => ok();\n',
        "utf8"
      );
      const cleanToDoctorRes = runDoctorJson(sandbox);
      assert.ok(
        cleanToDoctorRes.report.diagnostics.some(
          (d) => d.code === "AST001" && d.file === "src/clean.js"
        ),
        `Expected AST001 when src/clean.js imports src/doctor.js, got: ${JSON.stringify(cleanToDoctorRes.report.diagnostics)}`
      );

      // 3. Leaf modules importing bin/harness.js, src/hook.js, or src/init.js must FAIL AST001
      for (const forbiddenImport of ["../bin/harness.js", "./hook.js", "./init.js"]) {
        writeCleanFixtures();
        for (const leaf of leafModules) {
          fs.writeFileSync(
            path.join(sandbox, leaf),
            `import "${forbiddenImport}";\nexport const ok = true;\n`,
            "utf8"
          );
        }
        const res = runDoctorJson(sandbox);
        for (const leaf of leafModules) {
          assert.ok(
            res.report.diagnostics.some((d) => d.code === "AST001" && d.file === leaf),
            `Expected AST001 when ${leaf} imports ${forbiddenImport}, got: ${JSON.stringify(res.report.diagnostics)}`
          );
        }
      }
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

describe("TestRepositoryHygieneAndCi", () => {
  it("test_unused_gitignore_template_file_is_removed", () => {
    const deadTemplatePath = path.join(REPO_ROOT, "templates", "gitignore.tpl");
    assert.equal(
      fs.existsSync(deadTemplatePath),
      false,
      "Unreferenced templates/gitignore.tpl must be removed"
    );
  });

  it("test_removed_shell_doc_stubs_and_templates_do_not_exist", () => {
    for (const removedPath of [
      "PROJECTS.md",
      "docs/README.md",
      "docs/architecture",
      "templates/PROJECTS.md",
      "templates/docs/README.md",
      "templates/docs/architecture",
    ]) {
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, removedPath)),
        false,
        `Removed shell doc stub '${removedPath}' must not exist`
      );
    }
  });

  it("test_starter_agents_template_is_repo_agnostic_while_root_agents_is_custom", () => {
    const starterAgents = fs.readFileSync(path.join(REPO_ROOT, "templates", "AGENTS.md"), "utf8");
    const repoAgents = fs.readFileSync(path.join(REPO_ROOT, "AGENTS.md"), "utf8");
    assert.match(starterAgents, /harness doctor/);
    assert.equal(
      starterAgents.includes("./bin/harness.js"),
      false,
      "templates/AGENTS.md must be a repo-agnostic starter without repo-specific ./bin/harness.js"
    );
    assert.match(repoAgents, /npm test/);
    assert.match(repoAgents, /node \.\/bin\/harness\.js doctor/);
  });

  it("test_ci_workflow_exists_and_runs_tests_and_doctor", () => {
    const ciWorkflowPath = path.join(REPO_ROOT, ".github", "workflows", "ci.yml");
    assert.equal(
      fs.existsSync(ciWorkflowPath),
      true,
      ".github/workflows/ci.yml must exist"
    );
    const content = fs.readFileSync(ciWorkflowPath, "utf8");
    assert.match(
      content,
      /\bnpm\s+(?:run\s+)?test\b/,
      ".github/workflows/ci.yml must execute npm test"
    );
    assert.match(
      content,
      /\b(?:npm\s+run\s+doctor|(?:node\s+\.\/bin\/harness\.js|harness)\s+doctor)\b/,
      ".github/workflows/ci.yml must execute harness doctor"
    );
  });
});
