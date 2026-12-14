import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "bin", "harness.js");

function cleanEnvWithoutProtectedOverride(extraEnv = {}) {
  const env = { ...process.env, HARNESS_BIN: CLI_BIN, ...extraEnv };
  if (!("HARNESS_ALLOW_PROTECTED" in extraEnv)) {
    delete env.HARNESS_ALLOW_PROTECTED;
  }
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

function writeFileEnsuringDir(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

describe("TestSwiftArchitectureAnalysis", () => {
  it("test_swift_package_target_mapping_enforces_ast001_boundaries_and_ignores_comments", () => {
    withInitializedSandbox("swift-ast001-", (sandbox) => {
      writeFileEnsuringDir(
        path.join(sandbox, "app", "Package.swift"),
        [
          "// swift-tools-version: 5.9",
          "import PackageDescription",
          "",
          "let package = Package(",
          '    name: "IELTSWorkbench",',
          "    targets: [",
          "        .target(",
          '            name: "IELTSData",',
          "            dependencies: [",
          '                .product(name: "SQLite", package: "SQLite.swift")',
          "            ],",
          '            path: "Sources/Data"',
          "        ),",
          "        .target(",
          '            name: "IELTSViews",',
          '            dependencies: ["IELTSData"],',
          '            path: "Sources/Views"',
          "        ),",
          "    ]",
          ")",
          "",
        ].join("\n")
      );

      writeFileEnsuringDir(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            rootAllowlist: ["app"],
            architecture: {
              layers: [
                { name: "data", path: "app/Sources/Data", allowImportsFrom: [] },
                { name: "views", path: "app/Sources/Views", allowImportsFrom: ["data"] },
              ],
            },
          },
          null,
          2
        )
      );

      // Clean state: Views imports IELTSData (allowed); Data only has comments/strings mentioning IELTSViews
      const dataStoreFile = path.join(sandbox, "app", "Sources", "Data", "Store.swift");
      writeFileEnsuringDir(
        dataStoreFile,
        [
          "import Foundation",
          "// import IELTSViews",
          "/* outer comment /* import IELTSViews */ still commented out */",
          "let sampleDoc = \"\"\"",
          "import IELTSViews",
          "\"\"\"",
          "public struct Store {}",
          "",
        ].join("\n")
      );
      writeFileEnsuringDir(
        path.join(sandbox, "app", "Sources", "Views", "HomeView.swift"),
        [
          "import SwiftUI",
          "import IELTSData",
          "@testable import IELTSData",
          "public struct HomeView {}",
          "",
        ].join("\n")
      );

      const cleanRes = runDoctorJson(sandbox);
      assert.equal(cleanRes.status, 0, JSON.stringify(cleanRes.report.diagnostics));
      assert.equal(cleanRes.report.ok, true);
      assert.equal(
        cleanRes.report.diagnostics.some((d) => d.code === "AST001"),
        false
      );

      // Introduce disallowed cross-layer import from Data -> Views
      writeFileEnsuringDir(
        dataStoreFile,
        [
          "import Foundation",
          "import IELTSViews",
          "public struct Store {}",
          "",
        ].join("\n")
      );
      writeFileEnsuringDir(
        path.join(sandbox, "app", "Sources", "Data", "Sync.swift"),
        [
          "@_exported import IELTSViews",
          "import struct IELTSViews.HomeView",
          "",
        ].join("\n")
      );

      const violationRes = runDoctorJson(sandbox);
      assert.notEqual(
        violationRes.status,
        0,
        "Disallowed Swift import IELTSViews in Data layer must fail AST001"
      );
      assert.equal(violationRes.report.ok, false);
      assert.ok(
        violationRes.report.diagnostics.some(
          (d) =>
            d.code === "AST001" &&
            d.file === "app/Sources/Data/Store.swift" &&
            d.line === 2 &&
            (d.message || "").includes("views")
        ),
        `Expected AST001 on app/Sources/Data/Store.swift:2, got: ${JSON.stringify(violationRes.report.diagnostics)}`
      );
      assert.ok(
        violationRes.report.diagnostics.some(
          (d) =>
            d.code === "AST001" &&
            d.file === "app/Sources/Data/Sync.swift" &&
            d.line === 1
        ),
        `Expected AST001 on app/Sources/Data/Sync.swift:1, got: ${JSON.stringify(violationRes.report.diagnostics)}`
      );
      assert.ok(
        violationRes.report.diagnostics.some(
          (d) =>
            d.code === "AST001" &&
            d.file === "app/Sources/Data/Sync.swift" &&
            d.line === 2
        ),
        `Expected AST001 on app/Sources/Data/Sync.swift:2, got: ${JSON.stringify(violationRes.report.diagnostics)}`
      );
    });
  });

  it("test_swift_package_target_and_explicit_modules_avoid_system_module_false_positives", () => {
    withInitializedSandbox("swift-ast001-fallback-", (sandbox) => {
      writeFileEnsuringDir(
        path.join(sandbox, "app", "Package.swift"),
        [
          "// swift-tools-version: 5.9",
          "import PackageDescription",
          "",
          "let package = Package(",
          '    name: "MyApp",',
          "    targets: [",
          "        .target(",
          '            name: "MyAppFoundation",',
          '            path: "Sources/Foundation"',
          "        ),",
          "        .target(",
          '            name: "MyAppCore",',
          '            path: "Sources/Core"',
          "        ),",
          "    ]",
          ")",
          "",
        ].join("\n")
      );

      writeFileEnsuringDir(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            rootAllowlist: ["app"],
            architecture: {
              layers: [
                { name: "foundation", path: "app/Sources/Foundation", allowImportsFrom: [] },
                {
                  name: "ui",
                  path: "app/Sources/SwiftUI",
                  modules: ["MyAppUI"],
                  allowImportsFrom: [],
                },
                { name: "core", path: "app/Sources/Core", allowImportsFrom: [] },
              ],
            },
          },
          null,
          2
        )
      );

      writeFileEnsuringDir(
        path.join(sandbox, "app", "Sources", "Foundation", "Helpers.swift"),
        "import Foundation\npublic struct Helpers {}\n"
      );
      writeFileEnsuringDir(
        path.join(sandbox, "app", "Sources", "SwiftUI", "Canvas.swift"),
        "import SwiftUI\npublic struct Canvas {}\n"
      );
      const coreFile = path.join(sandbox, "app", "Sources", "Core", "Engine.swift");
      writeFileEnsuringDir(
        coreFile,
        ["import Foundation", "import SwiftUI", "public struct Engine {}", ""].join("\n")
      );

      const cleanRes = runDoctorJson(sandbox);
      assert.equal(
        cleanRes.status,
        0,
        `System imports Foundation/SwiftUI must not falsely match authoritative Package.swift target or explicit modules, got: ${JSON.stringify(cleanRes.report.diagnostics)}`
      );
      assert.equal(cleanRes.report.diagnostics.some((d) => d.code === "AST001"), false);

      // Importing the actual authoritative module names must still fail AST001
      writeFileEnsuringDir(
        coreFile,
        ["import MyAppFoundation", "import MyAppUI", "public struct Engine {}", ""].join("\n")
      );
      const failRes = runDoctorJson(sandbox);
      assert.notEqual(failRes.status, 0, "Disallowed imports of MyAppFoundation/MyAppUI must fail AST001");
      assert.ok(
        failRes.report.diagnostics.some(
          (d) => d.code === "AST001" && d.file === "app/Sources/Core/Engine.swift" && d.line === 1
        ),
        `Expected AST001 on Engine.swift:1, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
      assert.ok(
        failRes.report.diagnostics.some(
          (d) => d.code === "AST001" && d.file === "app/Sources/Core/Engine.swift" && d.line === 2
        ),
        `Expected AST001 on Engine.swift:2, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
    });
  });

  it("test_swift_core_cleanliness_catches_forbidden_patterns_and_respects_comments_and_ignore", () => {
    withInitializedSandbox("swift-ast002-", (sandbox) => {
      writeFileEnsuringDir(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            rootAllowlist: ["app"],
            architecture: {
              coreCleanliness: [
                {
                  paths: ["app/Sources/Data"],
                  forbiddenPatterns: ["\\bWKWebView\\b", "koolearn\\.com"],
                },
              ],
            },
          },
          null,
          2
        )
      );

      const repoFile = path.join(sandbox, "app", "Sources", "Data", "Repository.swift");

      // Comments (line + nested block) must be ignored
      writeFileEnsuringDir(
        repoFile,
        [
          "import Foundation",
          "// WKWebView is handled in app shell",
          "/* outer /* koolearn.com WKWebView */ still comment */",
          'let endpoint = "https://example.org/data"',
          "",
        ].join("\n")
      );
      const commentOnlyRes = runDoctorJson(sandbox);
      assert.equal(commentOnlyRes.status, 0, JSON.stringify(commentOnlyRes.report.diagnostics));
      assert.equal(commentOnlyRes.report.ok, true);

      // Actual code and string literal violations must fail AST002
      writeFileEnsuringDir(
        repoFile,
        [
          "import Foundation",
          "let webView = WKWebView()",
          'let scraperUrl = "https://koolearn.com/ielts"',
          "",
        ].join("\n")
      );
      const failRes = runDoctorJson(sandbox);
      assert.notEqual(failRes.status, 0, "Forbidden patterns in .swift must fail AST002");
      assert.ok(
        failRes.report.diagnostics.some(
          (d) => d.code === "AST002" && d.file === "app/Sources/Data/Repository.swift" && d.line === 2
        ),
        `Expected AST002 for WKWebView on line 2, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
      assert.ok(
        failRes.report.diagnostics.some(
          (d) => d.code === "AST002" && d.file === "app/Sources/Data/Repository.swift" && d.line === 3
        ),
        `Expected AST002 for koolearn.com on line 3, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );

      // Reasoned `// harness-ignore AST002: ...` suppresses AST002 cleanly
      writeFileEnsuringDir(
        repoFile,
        [
          "// harness-ignore AST002: temporary legacy migration adapter pending removal",
          "import Foundation",
          "let webView = WKWebView()",
          'let scraperUrl = "https://koolearn.com/ielts"',
          "",
        ].join("\n")
      );
      const ignoredRes = runDoctorJson(sandbox);
      assert.equal(ignoredRes.status, 0, JSON.stringify(ignoredRes.report.diagnostics));
      assert.equal(ignoredRes.report.ok, true);
    });
  });
});

describe("TestGoArchitectureAnalysis", () => {
  it("test_go_module_single_and_grouped_imports_enforce_ast001_boundaries", () => {
    withInitializedSandbox("go-ast001-", (sandbox) => {
      writeFileEnsuringDir(
        path.join(sandbox, "go.mod"),
        "module github.com/acme/demo\n\ngo 1.22\n"
      );
      writeFileEnsuringDir(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            rootAllowlist: ["internal"],
            architecture: {
              layers: [
                { name: "data", path: "internal/data", allowImportsFrom: [] },
                { name: "views", path: "internal/views", allowImportsFrom: ["data"] },
              ],
            },
          },
          null,
          2
        )
      );

      // Clean state: views imports data (allowed) + stdlib; data only has comments & raw backtick string
      writeFileEnsuringDir(
        path.join(sandbox, "internal", "views", "page.go"),
        [
          "package views",
          "",
          "import (",
          '\t"fmt"',
          '\t"github.com/acme/demo/internal/data"',
          ")",
          "",
          "func Render() { fmt.Println(data.Version) }",
          "",
        ].join("\n")
      );
      const dataFile = path.join(sandbox, "internal", "data", "store.go");
      writeFileEnsuringDir(
        dataFile,
        [
          "package data",
          "",
          '// import "github.com/acme/demo/internal/views"',
          "const Version = 1",
          'const Doc = `import "github.com/acme/demo/internal/views"`',
          "",
        ].join("\n")
      );

      const cleanRes = runDoctorJson(sandbox);
      assert.equal(cleanRes.status, 0, JSON.stringify(cleanRes.report.diagnostics));
      assert.equal(cleanRes.report.ok, true);

      // Single-line and grouped cross-layer violations in data layer
      writeFileEnsuringDir(
        path.join(sandbox, "internal", "data", "single.go"),
        [
          "package data",
          "",
          'import "github.com/acme/demo/internal/views"',
          "",
        ].join("\n")
      );
      writeFileEnsuringDir(
        path.join(sandbox, "internal", "data", "grouped.go"),
        [
          "package data",
          "",
          "import (",
          '\t"fmt"',
          '\tv "github.com/acme/demo/internal/views/components"',
          ")",
          "",
        ].join("\n")
      );

      const failRes = runDoctorJson(sandbox);
      assert.notEqual(failRes.status, 0, "Disallowed Go imports must fail AST001");
      assert.ok(
        failRes.report.diagnostics.some(
          (d) => d.code === "AST001" && d.file === "internal/data/single.go" && d.line === 3
        ),
        `Expected AST001 on internal/data/single.go:3, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
      assert.ok(
        failRes.report.diagnostics.some(
          (d) => d.code === "AST001" && d.file === "internal/data/grouped.go" && d.line === 5
        ),
        `Expected AST001 on internal/data/grouped.go:5, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
    });
  });

  it("test_go_core_cleanliness_ignores_comments_and_catches_backtick_strings", () => {
    withInitializedSandbox("go-ast002-", (sandbox) => {
      writeFileEnsuringDir(
        path.join(sandbox, "go.mod"),
        "module github.com/acme/demo\n\ngo 1.22\n"
      );
      writeFileEnsuringDir(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            rootAllowlist: ["internal"],
            architecture: {
              coreCleanliness: [
                {
                  paths: ["internal/data"],
                  forbiddenPatterns: ["koolearn\\.com", "\\bLegacyScraper\\b"],
                },
              ],
            },
          },
          null,
          2
        )
      );

      const repoFile = path.join(sandbox, "internal", "data", "client.go");
      writeFileEnsuringDir(
        repoFile,
        [
          "package data",
          "",
          "// LegacyScraper is retired; do not call koolearn.com",
          "/* koolearn.com */",
          'const BaseURL = "https://example.org"',
          "",
        ].join("\n")
      );
      const cleanRes = runDoctorJson(sandbox);
      assert.equal(cleanRes.status, 0, JSON.stringify(cleanRes.report.diagnostics));

      writeFileEnsuringDir(
        repoFile,
        [
          "package data",
          "",
          "const RawQuery = `",
          "https://koolearn.com/v1 // inside backtick raw string",
          "`",
          "",
        ].join("\n")
      );
      const failRes = runDoctorJson(sandbox);
      assert.notEqual(failRes.status, 0, "Forbidden literal inside Go backtick string must fail AST002");
      assert.ok(
        failRes.report.diagnostics.some(
          (d) => d.code === "AST002" && d.file === "internal/data/client.go" && d.line === 4
        ),
        `Expected AST002 on internal/data/client.go:4, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
    });
  });
});

describe("TestRustArchitectureAnalysis", () => {
  it("test_rust_crate_braced_and_super_imports_enforce_ast001_boundaries", () => {
    withInitializedSandbox("rust-ast001-", (sandbox) => {
      writeFileEnsuringDir(
        path.join(sandbox, "Cargo.toml"),
        '[package]\nname = "demo-app"\nversion = "0.1.0"\nedition = "2021"\n'
      );
      writeFileEnsuringDir(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            architecture: {
              layers: [
                { name: "data", path: "src/data", allowImportsFrom: [] },
                { name: "views", path: "src/views", allowImportsFrom: ["data"] },
              ],
            },
          },
          null,
          2
        )
      );

      // Clean state: views imports data (allowed); data has comments and raw strings only
      writeFileEnsuringDir(
        path.join(sandbox, "src", "views", "mod.rs"),
        [
          "use std::fmt;",
          "use crate::data::Store;",
          "pub struct Home;",
          "",
        ].join("\n")
      );
      writeFileEnsuringDir(
        path.join(sandbox, "src", "data", "mod.rs"),
        [
          "// use crate::views::Home;",
          "/* outer /* use crate::views::Home; */ still comment */",
          'pub const DOC: &str = r#"use crate::views::Home;"#;',
          "pub struct Store;",
          "",
        ].join("\n")
      );

      const cleanRes = runDoctorJson(sandbox);
      assert.equal(cleanRes.status, 0, JSON.stringify(cleanRes.report.diagnostics));
      assert.equal(cleanRes.report.ok, true);

      // Disallowed `use crate::...`, braced `use crate::{...}`, and `use super::...`
      writeFileEnsuringDir(
        path.join(sandbox, "src", "data", "direct.rs"),
        "use crate::views::Home;\n"
      );
      writeFileEnsuringDir(
        path.join(sandbox, "src", "data", "braced.rs"),
        "use crate::{data::Store, views::Home};\n"
      );
      writeFileEnsuringDir(
        path.join(sandbox, "src", "data", "mod.rs"),
        "use super::views::Home;\npub struct Store;\n"
      );

      const failRes = runDoctorJson(sandbox);
      assert.notEqual(failRes.status, 0, "Disallowed Rust cross-layer imports must fail AST001");
      assert.ok(
        failRes.report.diagnostics.some(
          (d) => d.code === "AST001" && d.file === "src/data/direct.rs" && d.line === 1
        ),
        `Expected AST001 on src/data/direct.rs:1, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
      assert.ok(
        failRes.report.diagnostics.some(
          (d) => d.code === "AST001" && d.file === "src/data/braced.rs" && d.line === 1
        ),
        `Expected AST001 on src/data/braced.rs:1, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
      assert.ok(
        failRes.report.diagnostics.some(
          (d) => d.code === "AST001" && d.file === "src/data/mod.rs" && d.line === 1
        ),
        `Expected AST001 on src/data/mod.rs:1, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
    });
  });

  it("test_rust_src_module_avoids_external_crate_collision_and_scopes_workspace_crates", () => {
    withInitializedSandbox("rust-ast001-external-", (sandbox) => {
      writeFileEnsuringDir(
        path.join(sandbox, "crates", "svc-a", "Cargo.toml"),
        '[package]\nname = "svc-a"\nversion = "0.1.0"\nedition = "2021"\n'
      );
      writeFileEnsuringDir(
        path.join(sandbox, "crates", "svc-b", "Cargo.toml"),
        '[package]\nname = "svc-b"\nversion = "0.1.0"\nedition = "2021"\n'
      );
      writeFileEnsuringDir(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            rootAllowlist: ["crates"],
            architecture: {
              layers: [
                { name: "svc-a-http", path: "crates/svc-a/src/http", allowImportsFrom: [] },
                { name: "svc-a-core", path: "crates/svc-a/src/core", allowImportsFrom: [] },
                { name: "svc-b-core", path: "crates/svc-b/src/core", allowImportsFrom: [] },
              ],
            },
          },
          null,
          2
        )
      );

      writeFileEnsuringDir(
        path.join(sandbox, "crates", "svc-a", "src", "http", "mod.rs"),
        "pub struct Client;\n"
      );
      const svcACore = path.join(sandbox, "crates", "svc-a", "src", "core", "mod.rs");
      writeFileEnsuringDir(
        svcACore,
        ["use http::StatusCode;", "pub fn ok() -> StatusCode { StatusCode::OK }", ""].join("\n")
      );
      writeFileEnsuringDir(
        path.join(sandbox, "crates", "svc-b", "src", "core", "mod.rs"),
        ["use http::StatusCode;", "use crate::http::LocalClient;", ""].join("\n")
      );

      // External `use http::StatusCode;` and sibling crate's own `use crate::http::LocalClient;` must NOT collide with `crates/svc-a/src/http`
      const cleanRes = runDoctorJson(sandbox);
      assert.equal(
        cleanRes.status,
        0,
        `External crate 'http' and sibling crate 'crate::http' must not collide with svc-a/src/http, got: ${JSON.stringify(cleanRes.report.diagnostics)}`
      );
      assert.equal(cleanRes.report.diagnostics.some((d) => d.code === "AST001"), false);

      // Same-crate `crate::http::Client` and named-crate `svc_a::http::Client` MUST still fail AST001
      writeFileEnsuringDir(
        svcACore,
        ["use crate::http::Client;", "use svc_a::http::Client as NamedClient;", ""].join("\n")
      );
      const failRes = runDoctorJson(sandbox);
      assert.notEqual(failRes.status, 0, "Disallowed crate::http and svc_a::http imports must fail AST001");
      assert.ok(
        failRes.report.diagnostics.some(
          (d) =>
            d.code === "AST001" &&
            d.file === "crates/svc-a/src/core/mod.rs" &&
            d.line === 1
        ),
        `Expected AST001 on crates/svc-a/src/core/mod.rs:1, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
      assert.ok(
        failRes.report.diagnostics.some(
          (d) =>
            d.code === "AST001" &&
            d.file === "crates/svc-a/src/core/mod.rs" &&
            d.line === 2
        ),
        `Expected AST001 on crates/svc-a/src/core/mod.rs:2, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
    });
  });

  it("test_rust_core_cleanliness_handles_lifetimes_and_nested_block_comments", () => {
    withInitializedSandbox("rust-ast002-", (sandbox) => {
      writeFileEnsuringDir(
        path.join(sandbox, "Cargo.toml"),
        '[package]\nname = "demo-app"\nversion = "0.1.0"\nedition = "2021"\n'
      );
      writeFileEnsuringDir(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify(
          {
            architecture: {
              coreCleanliness: [
                {
                  paths: ["src/data"],
                  forbiddenPatterns: ["koolearn\\.com", "\\bWebViewHandle\\b"],
                },
              ],
            },
          },
          null,
          2
        )
      );

      const parserFile = path.join(sandbox, "src", "data", "parser.rs");

      // Rust lifetimes ('a, 'static) and nested block comments must NOT break comment masking
      writeFileEnsuringDir(
        parserFile,
        [
          "pub fn slice_header<'a>(input: &'a str, fallback: &'static str) -> &'a str {",
          "    // WebViewHandle and koolearn.com in line comment after lifetimes",
          "    /* outer /* nested WebViewHandle */ koolearn.com still commented */",
          "    let slash = '/';",
          "    if input.is_empty() { fallback } else { input }",
          "}",
          "",
        ].join("\n")
      );
      const cleanRes = runDoctorJson(sandbox);
      assert.equal(cleanRes.status, 0, JSON.stringify(cleanRes.report.diagnostics));
      assert.equal(cleanRes.report.ok, true);

      // Actual forbidden pattern in Rust raw string & code must fail AST002
      writeFileEnsuringDir(
        parserFile,
        [
          "pub fn slice_header<'a>(input: &'a str) -> &'a str {",
          '    let _url = r#"https://koolearn.com/api"#;',
          "    let _h = WebViewHandle::new();",
          "    input",
          "}",
          "",
        ].join("\n")
      );
      const failRes = runDoctorJson(sandbox);
      assert.notEqual(failRes.status, 0, "Forbidden patterns in .rs must fail AST002");
      assert.ok(
        failRes.report.diagnostics.some(
          (d) => d.code === "AST002" && d.file === "src/data/parser.rs" && d.line === 2
        ),
        `Expected AST002 on src/data/parser.rs:2, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
      assert.ok(
        failRes.report.diagnostics.some(
          (d) => d.code === "AST002" && d.file === "src/data/parser.rs" && d.line === 3
        ),
        `Expected AST002 on src/data/parser.rs:3, got: ${JSON.stringify(failRes.report.diagnostics)}`
      );
    });
  });
});

describe("TestMultiLangRootAllowlist", () => {
  it("test_dir001_allows_swift_go_and_rust_root_config_files", () => {
    withInitializedSandbox("multilang-dir001-", (sandbox) => {
      writeFileEnsuringDir(
        path.join(sandbox, "Package.swift"),
        "// swift-tools-version: 5.9\n"
      );
      writeFileEnsuringDir(path.join(sandbox, "go.work"), "go 1.22\n");
      writeFileEnsuringDir(path.join(sandbox, "rustfmt.toml"), 'edition = "2021"\n');

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.ok, true);
      assert.equal(
        res.report.diagnostics.some((d) => d.code === "DIR001"),
        false,
        `Package.swift, go.work, rustfmt.toml must be allowed by DIR001, got: ${JSON.stringify(res.report.diagnostics)}`
      );
    });
  });
});

describe("TestMultiLangTestNaming", () => {
  it("test_tst001_blocks_phase_and_stage_test_filenames_for_go_swift_and_rust", () => {
    withInitializedSandbox("multilang-tst001-bad-", (sandbox) => {
      writeFileEnsuringDir(
        path.join(sandbox, "tests", "phase1_test.go"),
        "package tests\n"
      );
      writeFileEnsuringDir(
        path.join(sandbox, "tests", "Stage2Tests.swift"),
        "import XCTest\n"
      );
      writeFileEnsuringDir(
        path.join(sandbox, "tests", "test_phase1.rs"),
        "#[test]\nfn check() {}\n"
      );

      const res = runDoctorJson(sandbox);
      assert.notEqual(res.status, 0, "Phase/stage multi-language test filenames must fail TST001");
      assert.equal(res.report.ok, false);
      for (const expectedFile of [
        "tests/phase1_test.go",
        "tests/Stage2Tests.swift",
        "tests/test_phase1.rs",
      ]) {
        assert.ok(
          res.report.diagnostics.some(
            (d) => d.code === "TST001" && d.file === expectedFile
          ),
          `Expected TST001 on ${expectedFile}, got: ${JSON.stringify(res.report.diagnostics)}`
        );
      }
    });
  });

  it("test_tst001_allows_domain_named_test_files_for_go_swift_and_rust", () => {
    withInitializedSandbox("multilang-tst001-good-", (sandbox) => {
      writeFileEnsuringDir(
        path.join(sandbox, "tests", "schema_test.go"),
        "package tests\n"
      );
      writeFileEnsuringDir(
        path.join(sandbox, "tests", "BandCalculatorTests.swift"),
        "import XCTest\n"
      );
      writeFileEnsuringDir(
        path.join(sandbox, "tests", "parser_contract.rs"),
        "#[test]\nfn parses_valid_input() {}\n"
      );

      const res = runDoctorJson(sandbox);
      assert.equal(res.status, 0, JSON.stringify(res.report.diagnostics));
      assert.equal(res.report.ok, true);
      assert.equal(
        res.report.diagnostics.some((d) => d.code === "TST001"),
        false,
        `Domain-named Go/Swift/Rust test files must pass TST001, got: ${JSON.stringify(res.report.diagnostics)}`
      );
    });
  });
});

describe("TestMultiLangIncrementalHookChecks", () => {
  it("test_hook_checks_run_gofmt_and_rustfmt_incrementally_only_when_matching_files_change", () => {
    fs.mkdirSync(path.join(REPO_ROOT, "work"), { recursive: true });
    const sandbox = fs.mkdtempSync(path.join(REPO_ROOT, "work", "multilang-hook-"));
    const stateDir = fs.mkdtempSync(path.join(REPO_ROOT, "work", "multilang-hook-state-"));
    const binDir = path.join(sandbox, ".venv", "bin");
    const logFile = path.join(stateDir, "invocations.log");
    const escapedLog = logFile.replace(/'/g, "'\\''");

    try {
      assert.equal(runGit(sandbox, ["init", "-q"]).status, 0);
      assert.equal(runGit(sandbox, ["config", "user.name", "Harness Test"]).status, 0);
      assert.equal(runGit(sandbox, ["config", "user.email", "test@example.com"]).status, 0);
      assert.equal(runCli(sandbox, ["init"]).status, 0);

      fs.appendFileSync(path.join(sandbox, ".gitignore"), "\n.venv/\n", "utf8");
      writeFileEnsuringDir(
        path.join(sandbox, ".agents", "harness.json"),
        JSON.stringify({ rootAllowlist: [".venv"] }, null, 2)
      );
      writeFileEnsuringDir(path.join(sandbox, "go.mod"), "module example.com/poly\n\ngo 1.22\n");
      writeFileEnsuringDir(
        path.join(sandbox, "Cargo.toml"),
        '[package]\nname = "poly"\nversion = "0.1.0"\nedition = "2021"\n'
      );
      writeFileEnsuringDir(path.join(sandbox, "src", "main.go"), "package main\n");
      writeFileEnsuringDir(path.join(sandbox, "src", "lib.rs"), "pub fn ping() {}\n");

      writeExecutable(
        path.join(binDir, "gofmt"),
        [
          "#!/bin/sh",
          `printf 'gofmt\\t%s\\n' "$*" >> '${escapedLog}'`,
          'if [ "${STUB_GOFMT_FAIL:-0}" = "1" ]; then',
          '  printf "src/main.go\\n"',
          "fi",
          "exit 0",
          "",
        ].join("\n")
      );
      writeExecutable(
        path.join(binDir, "rustfmt"),
        [
          "#!/bin/sh",
          `printf 'rustfmt\\t%s\\n' "$*" >> '${escapedLog}'`,
          'if [ "${STUB_RUSTFMT_FAIL:-0}" = "1" ]; then',
          '  printf "Diff in src/lib.rs at line 1:\\n"',
          "  exit 1",
          "fi",
          "exit 0",
          "",
        ].join("\n")
      );

      assert.equal(runGit(sandbox, ["add", "-A"]).status, 0);
      assert.equal(
        runGit(sandbox, ["commit", "-m", "chore: baseline"], {
          env: cleanEnvWithoutProtectedOverride({ HARNESS_ALLOW_PROTECTED: "1" }),
        }).status,
        0
      );
      fs.rmSync(logFile, { force: true });

      const hookEnv = (extra = {}) =>
        cleanEnvWithoutProtectedOverride({
          ...extra,
        });

      // 1. Doc-only staged change must skip both gofmt and rustfmt
      fs.appendFileSync(path.join(sandbox, "README.md"), "\nDoc update.\n", "utf8");
      assert.equal(runGit(sandbox, ["add", "README.md"]).status, 0);
      const docRes = runCli(sandbox, ["hook", "run", "--staged", "--no-cache"], {
        env: hookEnv(),
      });
      assert.equal(docRes.status, 0, docRes.stderr + docRes.stdout);
      assert.equal(fs.existsSync(logFile), false, "Doc-only change must not invoke gofmt or rustfmt");

      // 2. Staged .go file triggers gofmt (and reports unformatted file) without invoking rustfmt
      writeFileEnsuringDir(path.join(sandbox, "src", "main.go"), "package main\nfunc main(){}\n");
      assert.equal(runGit(sandbox, ["add", "src/main.go"]).status, 0);
      const goFailRes = runCli(sandbox, ["hook", "run", "--staged", "--no-cache"], {
        env: hookEnv({ STUB_GOFMT_FAIL: "1" }),
      });
      assert.equal(goFailRes.status, 1, "Unformatted Go file must fail staged hook check");
      assert.match(goFailRes.stderr, /\[gofmt\]/);
      assert.match(goFailRes.stderr, /src\/main\.go/);
      const goLog = fs.readFileSync(logFile, "utf8");
      assert.match(goLog, /^gofmt\t-l src\/main\.go/m);
      assert.equal(/^rustfmt\t/m.test(goLog), false, "rustfmt must not run when only .go changed");

      // 3. Staged .rs file triggers rustfmt --check and reports unformatted file
      fs.rmSync(logFile, { force: true });
      writeFileEnsuringDir(path.join(sandbox, "src", "lib.rs"), "pub fn ping(){}\n");
      assert.equal(runGit(sandbox, ["add", "src/lib.rs"]).status, 0);
      const rsFailRes = runCli(sandbox, ["hook", "run", "--staged", "--no-cache"], {
        env: hookEnv({ STUB_GOFMT_FAIL: "0", STUB_RUSTFMT_FAIL: "1" }),
      });
      assert.equal(rsFailRes.status, 1, "Unformatted Rust file must fail staged hook check");
      assert.match(rsFailRes.stderr, /\[rustfmt\]/);
      assert.match(rsFailRes.stderr, /src\/lib\.rs/);
      const rsLog = fs.readFileSync(logFile, "utf8");
      assert.match(rsLog, /^rustfmt\t.*--check src\/lib\.rs/m);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
