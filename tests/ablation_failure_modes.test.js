import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "bin", "harness.js");
const WORK_DIR = path.join(REPO_ROOT, "work");

function makeWorkSandbox(prefix) {
  fs.mkdirSync(WORK_DIR, { recursive: true });
  return fs.mkdtempSync(path.join(WORK_DIR, `${prefix}-`));
}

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

function runGit(cwd, args, env) {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 15000,
    env,
  });
  assert.equal(res.error, undefined, res.error ? String(res.error) : "");
  assert.equal(
    res.status,
    0,
    `git ${args.join(" ")} failed (exit ${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`
  );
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
  assert.equal(res.status, 0, `Expected exit 0 from pre-tool hook, stderr: ${res.stderr}`);
  assert.ok(res.stdout.trim().length > 0, `Expected JSON decision on stdout, stderr: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "instanceof",
  "in",
  "of",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

const REGEX_PRECEDING_PUNCTUATORS = new Set([
  "(",
  ",",
  "=",
  ":",
  "[",
  "!",
  "&",
  "|",
  "?",
  "{",
  "}",
  ";",
  "~",
  "^",
  "%",
  "+",
  "-",
  "*",
  "<",
  ">",
]);

function canStartRegexLiteral(out, source) {
  let p = out.length - 1;
  while (p >= 0 && /\s/.test(out[p])) p -= 1;
  if (p < 0) return true;
  const prev = out[p];
  if (REGEX_PRECEDING_PUNCTUATORS.has(prev)) {
    return !((prev === "+" && out[p - 1] === "+") || (prev === "-" && out[p - 1] === "-"));
  }
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let start = p;
    while (start > 0 && /[A-Za-z0-9_$]/.test(out[start - 1])) start -= 1;
    return REGEX_PRECEDING_KEYWORDS.has(source.slice(start, p + 1));
  }
  return false;
}

function scanRegexLiteralEnd(source, slashIdx) {
  let j = slashIdx + 1;
  let inCharClass = false;
  while (j < source.length && source[j] !== "\n" && source[j] !== "\r") {
    if (source[j] === "\\") {
      j += 2;
      continue;
    }
    if (source[j] === "[") {
      inCharClass = true;
    } else if (source[j] === "]") {
      inCharClass = false;
    } else if (source[j] === "/" && !inCharClass) {
      j += 1;
      while (j < source.length && /[dgimsuvy]/.test(source[j])) j += 1;
      return j;
    }
    j += 1;
  }
  return -1;
}

function maskJsSource(source, { maskStrings = true } = {}) {
  const out = [];
  const tplStack = [];
  let i = 0;
  const n = source.length;

  while (i < n) {
    const top = tplStack.length > 0 ? tplStack[tplStack.length - 1] : null;
    if (top && !top.inExpr) {
      const ch = source[i];
      if (ch === "\\" && i + 1 < n) {
        if (maskStrings) {
          out.push(" ", source[i + 1] === "\n" ? "\n" : " ");
        } else {
          out.push(ch, source[i + 1]);
        }
        i += 2;
        continue;
      }
      if (ch === "`") {
        tplStack.pop();
        out.push("`");
        i += 1;
        continue;
      }
      if (ch === "$" && source[i + 1] === "{") {
        top.inExpr = true;
        top.braceDepth = 0;
        out.push(maskStrings ? " " : "$", maskStrings ? " " : "{");
        i += 2;
        continue;
      }
      out.push(maskStrings && ch !== "\n" ? " " : ch);
      i += 1;
      continue;
    }

    const ch = source[i];
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      while (i < n && source[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        out.push(source[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      if (i < n) {
        out.push(" ", " ");
        i += 2;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      out.push(quote);
      i += 1;
      while (i < n && source[i] !== quote) {
        if (source[i] === "\\" && i + 1 < n) {
          if (maskStrings) {
            out.push(" ", source[i + 1] === "\n" ? "\n" : " ");
          } else {
            out.push(source[i], source[i + 1]);
          }
          i += 2;
          continue;
        }
        if (source[i] === "\n") break;
        out.push(maskStrings ? " " : source[i]);
        i += 1;
      }
      if (i < n && source[i] === quote) {
        out.push(quote);
        i += 1;
      }
      continue;
    }

    if (ch === "`") {
      tplStack.push({ inExpr: false, braceDepth: 0 });
      out.push("`");
      i += 1;
      continue;
    }

    if (top && top.inExpr) {
      if (ch === "{") {
        top.braceDepth += 1;
        out.push("{");
        i += 1;
        continue;
      }
      if (ch === "}") {
        if (top.braceDepth === 0) {
          top.inExpr = false;
          out.push(maskStrings ? " " : "}");
          i += 1;
          continue;
        }
        top.braceDepth -= 1;
        out.push("}");
        i += 1;
        continue;
      }
    }

    if (ch === "/" && canStartRegexLiteral(out, source)) {
      const endIdx = scanRegexLiteralEnd(source, i);
      if (endIdx !== -1) {
        if (maskStrings) {
          out.push("/");
          for (let k = i + 1; k < endIdx; k += 1) out.push(" ");
        } else {
          for (let k = i; k < endIdx; k += 1) out.push(source[k]);
        }
        i = endIdx;
        continue;
      }
    }

    out.push(ch);
    i += 1;
  }

  return out.join("");
}

function findMatchingBrace(maskedSource, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < maskedSource.length; i += 1) {
    if (maskedSource[i] === "{") depth += 1;
    else if (maskedSource[i] === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findSwallowingMultilineCatches(source, fileLabel) {
  const masked = maskJsSource(source, { maskStrings: true });
  const findings = [];
  const tryRe = /\btry\s*\{/g;
  let m;

  while ((m = tryRe.exec(masked)) !== null) {
    const prevNonWs = masked.slice(0, m.index).trimEnd().slice(-1);
    if (prevNonWs === ".") continue;

    const tryOpen = m.index + m[0].length - 1;
    const tryClose = findMatchingBrace(masked, tryOpen);
    if (tryClose === -1) continue;

    const tryBodyMasked = masked.slice(tryOpen + 1, tryClose);
    const tryCodeLines = tryBodyMasked
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length;
    if (tryCodeLines <= 3) continue;

    const afterTry = masked.slice(tryClose + 1);
    const catchMatch = afterTry.match(
      /^\s*catch\s*(?:\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\))?\s*\{/
    );
    if (!catchMatch) continue;

    const catchOpen = tryClose + 1 + catchMatch[0].length - 1;
    const catchClose = findMatchingBrace(masked, catchOpen);
    if (catchClose === -1) continue;

    const catchParam = catchMatch[1] || "";
    const catchBodyMasked = masked.slice(catchOpen + 1, catchClose).trim();
    const tryLine = source.slice(0, m.index).split(/\r?\n/).length;
    const catchLine = source.slice(0, catchOpen).split(/\r?\n/).length;

    const isEmptyCatch = catchBodyMasked.length === 0;
    const isBareControlFlowSwallow =
      /^(?:(?:continue|break|return|void\s+[A-Za-z_$][A-Za-z0-9_$]*)\s*;?\s*)+$/.test(
        catchBodyMasked
      );

    let isSwallowing = isEmptyCatch || isBareControlFlowSwallow;

    if (!isSwallowing && catchParam) {
      const escapedParam = escapeRegExp(catchParam);
      const checksErrorCodeOrType =
        catchParam !== "_" &&
        (new RegExp(`\\b${escapedParam}\\s*(?:\\?\\.|\\.)\\s*(?:code|errno|name)\\b`).test(
          catchBodyMasked
        ) ||
          new RegExp(`\\b${escapedParam}\\s+instanceof\\b`).test(catchBodyMasked));
      const logsOrReports =
        /\bconsole\.(?:error|warn|log)\b/.test(catchBodyMasked) ||
        /\bprocess\.stderr\.write\b/.test(catchBodyMasked) ||
        /\b(?:issues|diagnostics|errors|warnings)\.push\b/.test(catchBodyMasked);
      const rethrows = /\bthrow\b/.test(catchBodyMasked);

      if (!checksErrorCodeOrType && !logsOrReports && !rethrows) {
        isSwallowing = true;
      }
    }

    if (isSwallowing) {
      findings.push({
        file: fileLabel,
        tryLine,
        catchLine,
        tryCodeLines,
        catchParam: catchParam || null,
      });
    }
  }

  return findings;
}

function findSingleRunArtifactDir(sandboxDir, taskSlug) {
  const artifactsRoot = path.join(sandboxDir, "artifacts");
  assert.ok(fs.existsSync(artifactsRoot), `Expected artifacts directory at ${artifactsRoot}`);
  const matches = fs
    .readdirSync(artifactsRoot)
    .filter((name) => name.endsWith(`-${taskSlug}`))
    .sort();
  assert.equal(
    matches.length,
    1,
    `Expected exactly 1 artifact directory ending with '-${taskSlug}', found: ${JSON.stringify(matches)}`
  );
  return path.join(artifactsRoot, matches[0]);
}

function parseCleanWorktreesSummary(stdout) {
  const match = stdout.match(
    /pruned (\d+) stale worktree metadata item\(s\), removed (\d+) ghost directory\(ies\), pruned (\d+) merged\/gone branch\(es\)(, refreshed \.git\/info\/refs)?\./
  );
  assert.ok(match, `Expected clean --worktrees summary line in stdout, got:\n${stdout}`);
  return {
    prunedWorktrees: Number.parseInt(match[1], 10),
    removedGhostDirs: Number.parseInt(match[2], 10),
    prunedBranches: Number.parseInt(match[3], 10),
    refreshedServerInfo: Boolean(match[4]),
  };
}

describe("TestCliRouterBoundary", () => {
  it("test_cli_entrypoint_stays_thin_without_runtime_parsing_or_io", () => {
    const source = fs.readFileSync(CLI_BIN, "utf8");
    const lineCount = source.split(/\r?\n/).length;
    assert.ok(
      lineCount <= 250,
      `Expected bin/harness.js to remain a thin CLI router (<= 250 lines), got ${lineCount} lines`
    );

    const codeWithoutComments = maskJsSource(source, { maskStrings: false });
    const forbiddenChecks = [
      { label: "parseDurationMs", pattern: /\bparseDurationMs\b/ },
      { label: "parseByteSize", pattern: /\bparseByteSize\b/ },
      { label: "child_process", pattern: /\b(?:node:)?child_process\b/ },
      { label: "node:fs", pattern: /\bnode:fs(?:\/promises)?\b/ },
      {
        label: "bare fs import/require",
        pattern: /(?:\bfrom\s+|\b(?:import|require)\s*\(\s*)['"]fs(?:\/promises)?['"]/,
      },
    ];

    const violations = forbiddenChecks
      .filter((check) => check.pattern.test(codeWithoutComments))
      .map((check) => check.label);

    assert.deepEqual(
      violations,
      [],
      `bin/harness.js must remain a thin router without runtime parsing/IO/subprocess logic; found: ${violations.join(", ")}`
    );
  });

  it("test_core_cleanliness_blocks_filesystem_subprocess_and_duration_parser_in_router", () => {
    const sandbox = makeWorkSandbox("ablation-fm1");
    try {
      const repoConfigPath = path.join(REPO_ROOT, ".agents", "harness.json");
      const sandboxAgentsDir = path.join(sandbox, ".agents");
      const sandboxBinDir = path.join(sandbox, "bin");
      fs.mkdirSync(sandboxAgentsDir, { recursive: true });
      fs.mkdirSync(sandboxBinDir, { recursive: true });
      fs.copyFileSync(repoConfigPath, path.join(sandboxAgentsDir, "harness.json"));

      const sandboxRouterPath = path.join(sandboxBinDir, "harness.js");

      // Baseline: real bin/harness.js must produce zero AST002 or CFG001 diagnostics.
      fs.copyFileSync(CLI_BIN, sandboxRouterPath);
      const baselineRes = runCli(sandbox, ["doctor", "--json"]);
      const baselineReport = JSON.parse(baselineRes.stdout);
      const baselineConfigErrors = baselineReport.diagnostics.filter((d) => d.code === "CFG001");
      const baselineAst002 = baselineReport.diagnostics.filter(
        (d) => d.code === "AST002" && d.file === "bin/harness.js"
      );
      assert.deepEqual(baselineConfigErrors, [], "Expected valid .agents/harness.json");
      assert.deepEqual(baselineAst002, [], "Expected clean bin/harness.js to pass AST002");

      const leakedSnippets = [
        {
          label: "node:fs",
          code: '#!/usr/bin/env node\nimport fs from "node:fs";\nconsole.log(Boolean(fs));\n',
        },
        {
          label: "node:child_process",
          code: '#!/usr/bin/env node\nimport { spawnSync } from "node:child_process";\nconsole.log(typeof spawnSync);\n',
        },
        {
          label: "parseDurationMs",
          code: '#!/usr/bin/env node\nfunction parseDurationMs(raw) {\n  return Number(raw) * 1000;\n}\nconsole.log(parseDurationMs("30"));\n',
        },
      ];

      const unblocked = [];
      for (const snippet of leakedSnippets) {
        fs.writeFileSync(sandboxRouterPath, snippet.code, "utf8");
        const res = runCli(sandbox, ["doctor", "--json"]);
        const report = JSON.parse(res.stdout);
        const hits = report.diagnostics.filter(
          (d) => d.code === "AST002" && d.file === "bin/harness.js"
        );
        if (hits.length === 0) {
          unblocked.push(snippet.label);
        }
      }

      assert.deepEqual(
        unblocked,
        [],
        `.agents/harness.json architecture.coreCleanliness (AST002) must mechanically block all router leakage patterns in bin/harness.js; unblocked: ${unblocked.join(", ")}`
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

describe("TestSandboxRunCompatibility", () => {
  it("test_sandbox_run_with_tty_without_timeout_uses_plain_spawn_and_writes_receipt", () => {
    const sandbox = makeWorkSandbox("ablation-fm2-tty");
    try {
      const smokeRes = runCli(sandbox, [
        "run",
        "tty-compat",
        "--tty",
        "--",
        process.execPath,
        "-e",
        "console.log('ok')",
      ]);
      assert.equal(
        smokeRes.status,
        0,
        `Expected exit 0 for 'harness run tty-compat --tty -- ...', stderr: ${smokeRes.stderr}`
      );

      const smokeArtDir = findSingleRunArtifactDir(sandbox, "tty-compat");
      const smokeReceipt = JSON.parse(
        fs.readFileSync(path.join(smokeArtDir, "receipt.json"), "utf8")
      );
      assert.equal(smokeReceipt.exitCode, 0);
      assert.equal(smokeReceipt.taskName, "tty-compat");
      assert.equal(
        Object.hasOwn(smokeReceipt, "watchdogTriggered"),
        false,
        `Expected no watchdogTriggered field without --timeout, got: ${JSON.stringify(smokeReceipt)}`
      );
      assert.match(fs.readFileSync(path.join(smokeArtDir, "stdout.log"), "utf8"), /\bok\b/);

      // Pin plain-spawn semantics under --tty without --timeout:
      // stdin remains inherited (not closed) and >100 identical lines do not trigger repeat-loop kill.
      const plainSpawnScript = [
        'const fs = require("node:fs");',
        'const stdinText = fs.readFileSync(0, "utf8").trim();',
        'for (let i = 0; i < 110; i++) console.log("identical-output-line");',
        'console.log(`STDIN=${stdinText} TTY=${process.env.TTY_COMPATIBLE || ""}`);',
      ].join(" ");
      const plainRes = runCli(
        sandbox,
        ["run", "tty-plain-spawn", "--tty", "--", process.execPath, "-e", plainSpawnScript],
        { input: "inherited-stdin-ok\n" }
      );
      assert.equal(
        plainRes.status,
        0,
        `Expected --tty without --timeout to preserve plain spawn (no repeat watchdog kill), stderr: ${plainRes.stderr}`
      );
      const plainArtDir = findSingleRunArtifactDir(sandbox, "tty-plain-spawn");
      const plainReceipt = JSON.parse(
        fs.readFileSync(path.join(plainArtDir, "receipt.json"), "utf8")
      );
      assert.equal(plainReceipt.exitCode, 0);
      assert.equal(Object.hasOwn(plainReceipt, "watchdogTriggered"), false);
      const plainStdout = fs.readFileSync(path.join(plainArtDir, "stdout.log"), "utf8");
      assert.match(plainStdout, /STDIN=inherited-stdin-ok\b/);
      assert.match(plainStdout, /TTY=1\b/);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("test_sandbox_run_legacy_syntax_without_separator_succeeds_and_writes_receipt", () => {
    const sandbox = makeWorkSandbox("ablation-fm2-legacy");
    try {
      const res = runCli(sandbox, [
        "run",
        "legacy-compat",
        process.execPath,
        "-e",
        "console.log('ok')",
      ]);
      assert.equal(
        res.status,
        0,
        `Expected exit 0 for legacy 'harness run legacy-compat <cmd>' without '--', stderr: ${res.stderr}`
      );

      const artDir = findSingleRunArtifactDir(sandbox, "legacy-compat");
      const receipt = JSON.parse(fs.readFileSync(path.join(artDir, "receipt.json"), "utf8"));
      assert.equal(receipt.exitCode, 0);
      assert.equal(receipt.taskName, "legacy-compat");
      assert.deepEqual(receipt.command, [process.execPath, "-e", "console.log('ok')"]);
      assert.equal(Object.hasOwn(receipt, "watchdogTriggered"), false);
      assert.match(fs.readFileSync(path.join(artDir, "stdout.log"), "utf8"), /\bok\b/);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

describe("TestSwallowedErrorContract", () => {
  it("test_error_lint_flags_multiline_swallowing_catch_and_allows_short_or_handled_guards", () => {
    const sample = `
function allowedCleanup(p) {
  try {
    fs.unlinkSync(p);
  } catch {
    // 1-line cleanup guard is allowed
  }
}

function allowedHandledCode(p) {
  try {
    const a = stepOne(p);
    const b = stepTwo(a);
    const c = stepThree(b);
    return stepFour(c);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
}

function allowedLogged(p) {
  try {
    const a = stepOne(p);
    const b = stepTwo(a);
    const c = stepThree(b);
    return stepFour(c);
  } catch (err) {
    console.error(err.message);
  }
}

function badEmptyCatch(p) {
  try {
    const a = stepOne(p);
    const b = stepTwo(a);
    const c = stepThree(b);
    return stepFour(c);
  } catch {
    // swallows ReferenceError / TypeError
  }
}

function badUnderscoreCatch(p) {
  try {
    const a = stepOne(p);
    const b = stepTwo(a);
    const c = stepThree(b);
    return stepFour(c);
  } catch (_) {
    // swallows everything
  }
}

function badUncheckedParamCatch(p) {
  try {
    const a = stepOne(p);
    const b = stepTwo(a);
    const c = stepThree(b);
    return stepFour(c);
  } catch (err) {
    return fallbackValue();
  }
}
`;
    const findings = findSwallowingMultilineCatches(sample, "inline-fixture.js");
    assert.equal(
      findings.length,
      3,
      `Expected exactly 3 swallowing catch findings in inline fixture, got: ${JSON.stringify(findings)}`
    );
    assert.deepEqual(
      findings.map((f) => f.catchParam),
      [null, "_", "err"]
    );
  });

  it("test_source_modules_contain_no_multiline_swallowing_catch_blocks", () => {
    const srcDir = path.join(REPO_ROOT, "src");
    const srcFiles = fs
      .readdirSync(srcDir)
      .filter((name) => name.endsWith(".js"))
      .sort();
    assert.ok(srcFiles.length > 0, "Expected source modules in src/");

    const allFindings = [];
    for (const fileName of srcFiles) {
      const content = fs.readFileSync(path.join(srcDir, fileName), "utf8");
      const findings = findSwallowingMultilineCatches(content, `src/${fileName}`);
      allFindings.push(...findings);
    }

    assert.deepEqual(
      allFindings,
      [],
      `Found ${allFindings.length} multi-line (>3 lines) try block(s) with silently swallowing catch clauses in src/*.js:\n${allFindings
        .map(
          (f) =>
            `  - ${f.file}:${f.tryLine} (try=${f.tryCodeLines} lines, catch at line ${f.catchLine}, param=${f.catchParam || "none"})`
        )
        .join("\n")}`
    );
  });
});

describe("TestHookPolicyGuard", () => {
  it("test_readonly_classifier_rejects_sandbox_run_and_mutating_clean_while_allowing_dry_run", () => {
    const sandbox = makeWorkSandbox("ablation-fm4-readonly");
    try {
      const initRes = runCli(sandbox, ["init"]);
      assert.equal(initRes.status, 0, initRes.stderr + initRes.stdout);

      // Seed a known TST001 violation so mutating turns trigger the Stop hook (exit 2)
      // while read-only turns short-circuit before doctor runs (exit 0, decision: "stop").
      const testsDir = path.join(sandbox, "tests");
      fs.mkdirSync(testsDir, { recursive: true });
      fs.writeFileSync(
        path.join(testsDir, "test_phase99.py"),
        "class TestDemo:\n    def test_input_returns_ok(self):\n        assert True\n",
        "utf8"
      );

      const transcriptPath = path.join(sandbox, "work", "transcript.jsonl");
      fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });

      const runAgentStopForCommand = (cmd) => {
        const lines = [
          {
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            content: `Run ${cmd}`,
          },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [
              {
                name: "run_command",
                args: { CommandLine: JSON.stringify(cmd) },
              },
            ],
          },
          {
            step_index: 2,
            source: "MODEL",
            type: "GENERIC",
            status: "DONE",
            content: "Completed",
          },
        ];
        fs.writeFileSync(
          transcriptPath,
          lines.map((line) => JSON.stringify(line)).join("\n") + "\n",
          "utf8"
        );
        const res = runCli(sandbox, ["hook", "run", "--agent"], {
          input: JSON.stringify({
            terminationReason: "NO_TOOL_CALL",
            transcriptPath,
          }),
        });
        return {
          status: res.status,
          stdout: res.stdout.trim(),
          stderr: res.stderr.trim(),
          json: res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null,
        };
      };

      const mustBeMutating = [
        "harness run demo -- git status",
        "harness run demo --timeout 30s -- git status",
        "node ./bin/harness.js run demo -- git status",
        "harness watch --timeout 30s -- harness run demo -- git status",
        "harness clean",
        "harness clean --all",
        "harness clean --worktrees",
      ];

      for (const cmd of mustBeMutating) {
        const res = runAgentStopForCommand(cmd);
        assert.equal(
          res.status,
          2,
          `Expected '${cmd}' to be classified as mutating (Stop hook exit 2), got ${res.status}: ${res.stdout}`
        );
        assert.equal(
          res.json?.decision,
          "continue",
          `Expected '${cmd}' to block Stop hook with decision=continue, got: ${JSON.stringify(res.json)}`
        );
        assert.match(res.json?.reason || "", /TST001/);
      }

      const mustBeReadOnly = [
        "harness clean --dry-run",
        "harness clean --worktrees --dry-run",
        "harness watch --timeout 30s -- harness clean --dry-run",
      ];

      for (const cmd of mustBeReadOnly) {
        const res = runAgentStopForCommand(cmd);
        assert.equal(
          res.status,
          0,
          `Expected '${cmd}' to be classified as read-only (Stop hook exit 0), got ${res.status}: ${res.stdout}`
        );
        assert.deepEqual(
          res.json,
          { decision: "stop" },
          `Expected '${cmd}' to skip Stop hook with decision=stop, got: ${JSON.stringify(res.json)}`
        );
      }
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("test_pre_tool_guard_denies_watch_without_timeout_even_with_extra_flags", () => {
    const missingTimeoutCommands = [
      "harness watch -- git status",
      "harness watch --max-output 1mb -- git status",
      "harness watch --idle-timeout 5m -- git status",
      "node ./bin/harness.js watch -- git status",
    ];

    for (const cmd of missingTimeoutCommands) {
      const verdict = runPreTool(cmd);
      assert.equal(
        verdict.decision,
        "deny",
        `Expected pre-tool hook to deny watch command missing --timeout ('${cmd}'), got: ${JSON.stringify(verdict)}`
      );
    }

    const validVerdict = runPreTool("harness watch --timeout 30s -- git status");
    assert.equal(
      validVerdict.decision,
      "allow",
      `Expected valid watched command with --timeout to be allowed, got: ${JSON.stringify(validVerdict)}`
    );
  });
});

describe("TestSuiteWiringAndDryRunImmutability", () => {
  it("test_package_test_script_wires_every_test_file_on_disk", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const testScript = String(pkg?.scripts?.test || "");
    assert.ok(testScript.trim().length > 0, "Expected non-empty scripts.test in package.json");

    const testFiles = fs
      .readdirSync(path.join(REPO_ROOT, "tests"))
      .filter((name) => name.endsWith(".test.js"))
      .sort();
    assert.ok(testFiles.length > 0, "Expected test files in tests/");

    const unwired = testFiles.filter((fileName) => {
      const pattern = new RegExp(
        `(?:^|[\\s"'\\x60]|\\./)tests/${escapeRegExp(fileName)}(?=$|[\\s"'\\x60;&|])`
      );
      return !pattern.test(testScript);
    });

    assert.deepEqual(
      unwired,
      [],
      `Every tests/*.test.js file on disk must be wired into package.json scripts.test; unwired: ${unwired.map((f) => `tests/${f}`).join(", ")}`
    );
  });

  it("test_worktree_clean_dry_run_makes_no_mutations_and_matches_live_cleanup", () => {
    const sandbox = makeWorkSandbox("ablation-fm5-dryrun");
    try {
      const fakeHome = path.join(sandbox, "home");
      const remoteDir = path.join(sandbox, "remote.git");
      const localDir = path.join(sandbox, "local");
      fs.mkdirSync(fakeHome, { recursive: true });

      const env = {
        ...process.env,
        HOME: fakeHome,
        HARNESS_WORKTREE_COOLDOWN_MS: "0",
        GIT_CONFIG_NOSYSTEM: "1",
      };

      runGit(sandbox, ["init", "-q", "--bare", "-b", "main", remoteDir], env);
      runGit(sandbox, ["clone", "-q", remoteDir, localDir], env);
      runGit(localDir, ["config", "user.name", "Harness Test"], env);
      runGit(localDir, ["config", "user.email", "harness@example.com"], env);
      runGit(localDir, ["checkout", "-q", "-B", "main"], env);

      fs.writeFileSync(path.join(localDir, "README.md"), "# baseline\n", "utf8");
      runGit(localDir, ["add", "README.md"], env);
      runGit(localDir, ["commit", "-q", "--no-verify", "-m", "initial commit"], env);
      runGit(localDir, ["push", "-q", "-u", "origin", "main"], env);

      // 1. Merged branch with no linked worktree
      runGit(localDir, ["checkout", "-q", "-b", "feat/merged-dryrun"], env);
      fs.writeFileSync(path.join(localDir, "merged.txt"), "merged\n", "utf8");
      runGit(localDir, ["add", "merged.txt"], env);
      runGit(localDir, ["commit", "-q", "--no-verify", "-m", "feat: merged"], env);
      runGit(localDir, ["push", "-q", "-u", "origin", "feat/merged-dryrun"], env);
      runGit(localDir, ["checkout", "-q", "main"], env);
      runGit(
        localDir,
        ["merge", "-q", "--no-ff", "--no-verify", "feat/merged-dryrun", "-m", "Merge feat/merged-dryrun"],
        env
      );
      runGit(localDir, ["push", "-q", "origin", "main"], env);

      // 2. Gone-upstream squash-merged branch checked out in a clean linked worktree
      const wtContainer = path.join(localDir, ".claude", "worktrees");
      fs.mkdirSync(wtContainer, { recursive: true });
      const goneWtDir = path.join(wtContainer, "wt-gone");
      runGit(localDir, ["worktree", "add", "-q", "-b", "feat/gone-wt", goneWtDir, "main"], env);
      fs.writeFileSync(path.join(goneWtDir, "squashed.txt"), "squashed\n", "utf8");
      runGit(goneWtDir, ["add", "squashed.txt"], env);
      runGit(goneWtDir, ["commit", "-q", "--no-verify", "-m", "feat: squashed"], env);
      runGit(goneWtDir, ["push", "-q", "-u", "origin", "feat/gone-wt"], env);
      runGit(localDir, ["merge", "-q", "--squash", "feat/gone-wt"], env);
      runGit(localDir, ["commit", "-q", "--no-verify", "-m", "squash feat/gone-wt"], env);
      runGit(localDir, ["push", "-q", "origin", "main"], env);
      runGit(localDir, ["push", "-q", "origin", "--delete", "feat/gone-wt"], env);
      runGit(localDir, ["fetch", "-q", "--prune", "origin"], env);

      // 3. Stale worktree metadata (physical dir removed) + orphaned ghost directory
      const staleWtDir = path.join(wtContainer, "wt-stale");
      runGit(localDir, ["worktree", "add", "-q", "--detach", staleWtDir, "main"], env);
      fs.rmSync(staleWtDir, { recursive: true, force: true });

      const ghostDir = path.join(wtContainer, "orphan-ghost");
      fs.mkdirSync(ghostDir, { recursive: true });
      const ghostFile = path.join(ghostDir, "stray.txt");
      fs.writeFileSync(ghostFile, "ghost\n", "utf8");
      const pastDate = new Date(Date.now() - 60_000);
      fs.utimesSync(ghostFile, pastDate, pastDate);
      fs.utimesSync(ghostDir, pastDate, pastDate);

      // 4. Materialize .git/info/refs so dry-run immutability & live refresh are observable
      runGit(localDir, ["update-server-info"], env);
      const infoRefsPath = path.join(localDir, ".git", "info", "refs");
      assert.ok(fs.existsSync(infoRefsPath), "Expected .git/info/refs to exist before dry-run");

      const snapshotState = () => ({
        refs: runGit(localDir, ["for-each-ref", "--format=%(refname) %(objectname)"], env).stdout,
        worktreeList: runGit(localDir, ["worktree", "list", "--porcelain"], env).stdout,
        worktreeMeta: fs.existsSync(path.join(localDir, ".git", "worktrees"))
          ? fs.readdirSync(path.join(localDir, ".git", "worktrees")).sort()
          : [],
        containerEntries: fs.existsSync(wtContainer) ? fs.readdirSync(wtContainer).sort() : [],
        infoRefs: fs.readFileSync(infoRefsPath, "utf8"),
      });

      const beforeDryRun = snapshotState();
      assert.match(beforeDryRun.infoRefs, /refs\/heads\/feat\/merged-dryrun/);
      assert.match(beforeDryRun.infoRefs, /refs\/heads\/feat\/gone-wt/);

      const dryRunRes = runCli(localDir, ["clean", "--worktrees", "--dry-run"], { env });
      assert.equal(
        dryRunRes.status,
        0,
        `Expected exit 0 from dry-run worktree clean, stderr: ${dryRunRes.stderr}`
      );
      const dryRunSummary = parseCleanWorktreesSummary(dryRunRes.stdout);
      assert.ok(dryRunSummary.prunedWorktrees >= 3, `Expected >= 3 pruned worktree items in dry-run, got ${JSON.stringify(dryRunSummary)}`);
      assert.ok(dryRunSummary.removedGhostDirs >= 2, `Expected >= 2 ghost/linked dirs in dry-run, got ${JSON.stringify(dryRunSummary)}`);
      assert.equal(dryRunSummary.prunedBranches, 2, `Expected 2 pruned branches in dry-run, got ${JSON.stringify(dryRunSummary)}`);
      assert.equal(dryRunSummary.refreshedServerInfo, true);

      // Dry-run must perform ZERO mutations on branches, worktrees, ghost dirs, or .git/info/refs.
      const afterDryRun = snapshotState();
      assert.deepEqual(
        afterDryRun,
        beforeDryRun,
        "Expected 'harness clean --worktrees --dry-run' to leave all branches, worktrees, container directories, and .git/info/refs completely unchanged"
      );

      // Live run must perform the exact cleanup predicted by dry-run.
      const liveRes = runCli(localDir, ["clean", "--worktrees"], { env });
      assert.equal(
        liveRes.status,
        0,
        `Expected exit 0 from live worktree clean, stderr: ${liveRes.stderr}`
      );
      const liveSummary = parseCleanWorktreesSummary(liveRes.stdout);
      assert.deepEqual(
        liveSummary,
        dryRunSummary,
        `Expected live cleanup summary ${JSON.stringify(liveSummary)} to match dry-run summary ${JSON.stringify(dryRunSummary)}`
      );

      const afterLive = snapshotState();
      assert.doesNotMatch(afterLive.refs, /refs\/heads\/feat\/merged-dryrun/);
      assert.doesNotMatch(afterLive.refs, /refs\/heads\/feat\/gone-wt/);
      assert.match(afterLive.refs, /refs\/heads\/main/);
      assert.deepEqual(afterLive.worktreeMeta, []);
      assert.deepEqual(afterLive.containerEntries, []);
      assert.doesNotMatch(afterLive.infoRefs, /refs\/heads\/feat\/merged-dryrun/);
      assert.doesNotMatch(afterLive.infoRefs, /refs\/heads\/feat\/gone-wt/);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
