import fs from "node:fs";
import path from "node:path";

/**
 * Multi-language source file extension matcher used by AST001 / AST002 and multi-language guards.
 * Covers Python, JS/TS, Swift, Go, Rust, Java/Kotlin, C/C++/ObjC, C#, Ruby, and Shell.
 */
export const MULTI_LANG_SOURCE_EXT_RE =
  /\.(?:py|js|jsx|mjs|cjs|ts|tsx|swift|go|rs|java|kt|kts|c|cc|cpp|cxx|h|hpp|m|mm|cs|rb|sh)$/i;

/**
 * Additional ecosystem manifest/config files allowed at repository root by DIR001.
 */
export const EXTRA_ROOT_ALLOWED_FILES = [
  "Package.swift",
  "Package.resolved",
  "go.work",
  "go.work.sum",
  "rust-toolchain.toml",
  "rustfmt.toml",
  "clippy.toml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "pom.xml",
  "Gemfile",
  "Gemfile.lock",
];

const JS_TS_EXTS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"]);
const HASH_COMMENT_EXTS = new Set([".py", ".rb", ".sh"]);
const C_FAMILY_EXTS = new Set([
  ".swift",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".kts",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hpp",
  ".m",
  ".mm",
  ".cs",
]);
const NESTED_BLOCK_COMMENT_EXTS = new Set([".swift", ".rs"]);
const TRIPLE_DOUBLE_QUOTE_EXTS = new Set([".swift", ".kt", ".kts", ".java", ".cs"]);
const C_LIKE_EXTS = new Set([".c", ".cc", ".cpp", ".cxx", ".h", ".hpp", ".m", ".mm"]);
const CXX_EXTS = new Set([".cc", ".cpp", ".cxx", ".hpp", ".h"]);
const JVM_EXTS = new Set([".java", ".kt", ".kts"]);
const RUST_CHAR_LITERAL_RE =
  /^'(?:\\(?:[nrt0\\'"]|x[0-9A-Fa-f]{2}|u\{[0-9A-Fa-f_]{1,6}\})|[^'\\\r\n])'/u;

function getFileExt(relFile) {
  const s = String(relFile || "").trim().toLowerCase();
  const dot = s.lastIndexOf(".");
  return dot === -1 ? "" : s.slice(dot);
}

function normalizeRelPath(rawPath) {
  return String(rawPath || "")
    .trim()
    .split(path.sep)
    .join("/")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

function lineNumberAt(text, index) {
  let line = 1;
  const bound = Math.min(index, text.length);
  for (let i = 0; i < bound; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Return whether `relPath` is a supported multi-language source file.
 */
export function isSupportedSourceFile(relPath) {
  return typeof relPath === "string" && MULTI_LANG_SOURCE_EXT_RE.test(relPath);
}

/**
 * Mask `# ...` comments for Python, Ruby, and Shell while preserving strings and exact line/char offsets.
 */
function maskHashComments(content, ext) {
  const out = [];
  const len = content.length;
  const isSh = ext === ".sh";
  let i = 0;

  while (i < len) {
    const ch = content[i];

    // Triple-quoted strings ("""...""" or '''...''')
    if (ch === '"' || ch === "'") {
      const triple = content.slice(i, i + 3);
      if (triple === '"""' || triple === "'''") {
        out.push(triple);
        i += 3;
        while (i < len && content.slice(i, i + 3) !== triple) {
          if (content[i] === "\\" && i + 1 < len) {
            out.push(content[i], content[i + 1]);
            i += 2;
          } else {
            out.push(content[i]);
            i++;
          }
        }
        if (i < len) {
          out.push(triple);
          i += 3;
        }
        continue;
      }

      const quote = ch;
      out.push(ch);
      i++;
      while (i < len && content[i] !== quote) {
        if (!(isSh && quote === "'") && content[i] === "\\" && i + 1 < len) {
          out.push(content[i], content[i + 1]);
          i += 2;
        } else {
          if (content[i] === "\n" || content[i] === "\r") {
            break;
          }
          out.push(content[i]);
          i++;
        }
      }
      if (i < len && content[i] === quote) {
        out.push(content[i]);
        i++;
      }
      continue;
    }

    if (ch === "#") {
      // In shell scripts, `#` starts a comment only at start of a word (never in `$#` or `${#var}`)
      const startsComment = !isSh || i === 0 || /[\s;&|(]/.test(content[i - 1]);
      if (startsComment) {
        while (i < len && content[i] !== "\n" && content[i] !== "\r") {
          out.push(" ");
          i++;
        }
        continue;
      }
    }

    out.push(ch);
    i++;
  }

  return out.join("");
}

/**
 * Mask C-family comments (`// ...` and `/* ... * /`, with nested block comments for Swift & Rust),
 * preserving string literals (or masking string interiors when `maskStrings` is true) and exact offsets.
 */
function maskCStyle(content, ext, { maskStrings = false } = {}) {
  const out = [];
  const len = content.length;
  const supportsNestedBlockComments = NESTED_BLOCK_COMMENT_EXTS.has(ext);
  const isSwift = ext === ".swift";
  const isRust = ext === ".rs";
  const isGo = ext === ".go";
  const isCs = ext === ".cs";
  const isKotlin = ext === ".kt" || ext === ".kts";
  const isCxx = CXX_EXTS.has(ext);
  const supportsTripleDouble = TRIPLE_DOUBLE_QUOTE_EXTS.has(ext);
  let i = 0;

  const pushStrChar = (c) => {
    if (!maskStrings || c === "\n" || c === "\r") {
      out.push(c);
    } else {
      out.push(" ");
    }
  };

  while (i < len) {
    const ch = content[i];

    // 1. Line comments (`// ...`)
    if (ch === "/" && content[i + 1] === "/") {
      while (i < len && content[i] !== "\n" && content[i] !== "\r") {
        out.push(" ");
        i++;
      }
      continue;
    }

    // 2. Block comments (`/* ... */`, nested for Swift & Rust)
    if (ch === "/" && content[i + 1] === "*") {
      out.push(" ", " ");
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
        if (supportsNestedBlockComments && content[i] === "/" && content[i + 1] === "*") {
          depth++;
          out.push(" ", " ");
          i += 2;
        } else if (content[i] === "*" && content[i + 1] === "/") {
          depth--;
          out.push(" ", " ");
          i += 2;
        } else {
          out.push(content[i] === "\n" || content[i] === "\r" ? content[i] : " ");
          i++;
        }
      }
      continue;
    }

    // 3. Swift extended string delimiters: `#"..."#` and `#"""..."""#`
    if (isSwift && ch === "#") {
      let hashEnd = i;
      while (hashEnd < len && content[hashEnd] === "#") hashEnd++;
      const hashCount = hashEnd - i;
      if (content.slice(hashEnd, hashEnd + 3) === '"""') {
        const delim = "#".repeat(hashCount);
        const closeSeq = `"""${delim}`;
        const escSeq = `\\${delim}`;
        out.push(content.slice(i, hashEnd + 3));
        i = hashEnd + 3;
        while (i < len && content.slice(i, i + closeSeq.length) !== closeSeq) {
          if (content.slice(i, i + escSeq.length) === escSeq && i + escSeq.length < len) {
            for (let k = 0; k <= escSeq.length; k++) {
              pushStrChar(content[i + k]);
            }
            i += escSeq.length + 1;
          } else {
            pushStrChar(content[i]);
            i++;
          }
        }
        if (i < len) {
          out.push(closeSeq);
          i += closeSeq.length;
        }
        continue;
      }
      if (content[hashEnd] === '"') {
        const delim = "#".repeat(hashCount);
        const closeSeq = `"${delim}`;
        const escSeq = `\\${delim}`;
        out.push(content.slice(i, hashEnd + 1));
        i = hashEnd + 1;
        while (
          i < len &&
          content[i] !== "\n" &&
          content[i] !== "\r" &&
          content.slice(i, i + closeSeq.length) !== closeSeq
        ) {
          if (content.slice(i, i + escSeq.length) === escSeq && i + escSeq.length < len) {
            for (let k = 0; k <= escSeq.length; k++) {
              pushStrChar(content[i + k]);
            }
            i += escSeq.length + 1;
          } else {
            pushStrChar(content[i]);
            i++;
          }
        }
        if (i < len && content.slice(i, i + closeSeq.length) === closeSeq) {
          out.push(closeSeq);
          i += closeSeq.length;
        }
        continue;
      }
    }

    // 4. Rust raw strings: `r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`
    if (
      isRust &&
      (ch === "r" || ch === "b" || ch === "c") &&
      (i === 0 || !/[A-Za-z0-9_]/.test(content[i - 1]))
    ) {
      let rPos = i;
      if ((ch === "b" || ch === "c") && content[i + 1] === "r") {
        rPos = i + 1;
      }
      if (content[rPos] === "r") {
        let j = rPos + 1;
        while (j < len && content[j] === "#") j++;
        if (content[j] === '"') {
          const hashCount = j - (rPos + 1);
          const closeSeq = `"${"#".repeat(hashCount)}`;
          out.push(content.slice(i, j + 1));
          i = j + 1;
          while (i < len && content.slice(i, i + closeSeq.length) !== closeSeq) {
            pushStrChar(content[i]);
            i++;
          }
          if (i < len) {
            out.push(closeSeq);
            i += closeSeq.length;
          }
          continue;
        }
      }
    }

    // 5. C++ raw string literals: `R"delim(...)delim"`
    if (
      isCxx &&
      ch === "R" &&
      content[i + 1] === '"' &&
      (i === 0 || !/[A-Za-z0-9_]/.test(content[i - 1]))
    ) {
      let dEnd = i + 2;
      while (
        dEnd < len &&
        dEnd - (i + 2) <= 16 &&
        content[dEnd] !== "(" &&
        !/[\s\\)"\r\n]/.test(content[dEnd])
      ) {
        dEnd++;
      }
      if (dEnd < len && content[dEnd] === "(") {
        const delim = content.slice(i + 2, dEnd);
        const closeSeq = `)${delim}"`;
        out.push(content.slice(i, dEnd + 1));
        i = dEnd + 1;
        while (i < len && content.slice(i, i + closeSeq.length) !== closeSeq) {
          pushStrChar(content[i]);
          i++;
        }
        if (i < len) {
          out.push(closeSeq);
          i += closeSeq.length;
        }
        continue;
      }
    }

    // 6. C# verbatim strings: `@"..."` (`""` escapes a quote)
    if (isCs && ch === "@" && content[i + 1] === '"') {
      out.push("@", '"');
      i += 2;
      while (i < len) {
        if (content[i] === '"') {
          if (content[i + 1] === '"') {
            pushStrChar('"');
            pushStrChar('"');
            i += 2;
          } else {
            out.push('"');
            i++;
            break;
          }
        } else {
          pushStrChar(content[i]);
          i++;
        }
      }
      continue;
    }

    // 7. Go backtick raw strings (multiline, no escapes)
    if (isGo && ch === "`") {
      out.push("`");
      i++;
      while (i < len && content[i] !== "`") {
        pushStrChar(content[i]);
        i++;
      }
      if (i < len && content[i] === "`") {
        out.push("`");
        i++;
      }
      continue;
    }

    // 8. Triple-double-quoted strings (`"""..."""`) in Swift, Kotlin, Java, C#
    if (supportsTripleDouble && ch === '"' && content.slice(i, i + 3) === '"""') {
      const noBackslashEscape = isKotlin || isCs;
      out.push('"""');
      i += 3;
      while (i < len && content.slice(i, i + 3) !== '"""') {
        if (!noBackslashEscape && content[i] === "\\" && i + 1 < len) {
          pushStrChar(content[i]);
          pushStrChar(content[i + 1]);
          i += 2;
        } else {
          pushStrChar(content[i]);
          i++;
        }
      }
      if (i < len) {
        out.push('"""');
        i += 3;
      }
      continue;
    }

    // 9. Standard double-quoted strings (`"..."`)
    if (ch === '"') {
      out.push('"');
      i++;
      while (i < len && content[i] !== '"') {
        if (content[i] === "\\" && i + 1 < len) {
          pushStrChar(content[i]);
          pushStrChar(content[i + 1]);
          i += 2;
        } else {
          if (!isRust && (content[i] === "\n" || content[i] === "\r")) {
            break;
          }
          pushStrChar(content[i]);
          i++;
        }
      }
      if (i < len && content[i] === '"') {
        out.push('"');
        i++;
      }
      continue;
    }

    // 10. Single-quoted char literals
    if (ch === "'") {
      if (isRust) {
        // Distinguish Rust char literals ('x', '\n', '\u{1F600}') from lifetimes ('a, 'static)
        const m = content.slice(i, i + 20).match(RUST_CHAR_LITERAL_RE);
        if (m) {
          const lit = m[0];
          out.push("'");
          for (let k = 1; k < lit.length - 1; k++) {
            pushStrChar(lit[k]);
          }
          out.push("'");
          i += lit.length;
          continue;
        }
        // Lifetime or label: emit `'` without entering a char literal
        out.push(ch);
        i++;
        continue;
      }

      // Swift has no single-quoted literals; C++14 uses `'` as numeric digit separator (e.g., 1'000)
      if (!isSwift && !(isCxx && i > 0 && /[0-9A-Fa-f]/.test(content[i - 1]))) {
        out.push("'");
        i++;
        while (i < len && content[i] !== "'") {
          if (content[i] === "\\" && i + 1 < len) {
            pushStrChar(content[i]);
            pushStrChar(content[i + 1]);
            i += 2;
          } else {
            if (content[i] === "\n" || content[i] === "\r") {
              break;
            }
            pushStrChar(content[i]);
            i++;
          }
        }
        if (i < len && content[i] === "'") {
          out.push("'");
          i++;
        }
        continue;
      }
    }

    out.push(ch);
    i++;
  }

  return out.join("");
}

/**
 * Mask comments for any supported source language while preserving string literals,
 * exact newlines, and exact character offsets.
 */
export function maskCommentsForFile(content, relFile, fallbackJsPyMask) {
  if (typeof content !== "string" || !content) return "";
  const ext = getFileExt(relFile);

  if (JS_TS_EXTS.has(ext)) {
    if (typeof fallbackJsPyMask === "function") {
      return fallbackJsPyMask(content, false);
    }
    return maskCStyle(content, ".js", { maskStrings: false });
  }

  if (HASH_COMMENT_EXTS.has(ext)) {
    if (ext === ".py" && typeof fallbackJsPyMask === "function") {
      return fallbackJsPyMask(content, true);
    }
    return maskHashComments(content, ext);
  }

  if (C_FAMILY_EXTS.has(ext)) {
    return maskCStyle(content, ext, { maskStrings: false });
  }

  return content;
}

/**
 * Search `layerRelPath` and its ancestor directories up to `targetRoot` (inclusive) for `fileName`.
 */
function findNearestFileInAncestors(targetRoot, layerRelPath, fileName) {
  const rootAbs = path.resolve(targetRoot);
  const normLayer = normalizeRelPath(layerRelPath);
  let curAbs = normLayer ? path.resolve(rootAbs, normLayer) : rootAbs;

  try {
    if (fs.existsSync(curAbs) && fs.statSync(curAbs).isFile()) {
      curAbs = path.dirname(curAbs);
    }
  } catch {
    curAbs = path.dirname(curAbs);
  }

  // If path does not exist yet on disk and looks like a file with a source extension, start at its parent
  if (!fs.existsSync(curAbs) && MULTI_LANG_SOURCE_EXT_RE.test(curAbs)) {
    curAbs = path.dirname(curAbs);
  }

  while (true) {
    const candidate = path.join(curAbs, fileName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore stat error
    }
    if (curAbs === rootAbs) break;
    const parent = path.dirname(curAbs);
    if (parent === curAbs || !parent.startsWith(rootAbs)) break;
    curAbs = parent;
  }

  return null;
}

/**
 * Extract balanced parenthesized slice starting at `openParenIdx` in Swift source,
 * respecting Swift string literals so `)` inside strings does not prematurely close the call.
 */
function findMatchingParen(text, openParenIdx) {
  let depth = 0;
  let i = openParenIdx;
  const len = text.length;

  while (i < len) {
    const ch = text[i];
    if (ch === '"') {
      if (text.slice(i, i + 3) === '"""') {
        i += 3;
        while (i < len && text.slice(i, i + 3) !== '"""') {
          i += text[i] === "\\" && i + 1 < len ? 2 : 1;
        }
        i += 3;
        continue;
      }
      i++;
      while (i < len && text[i] !== '"' && text[i] !== "\n" && text[i] !== "\r") {
        i += text[i] === "\\" && i + 1 < len ? 2 : 1;
      }
      if (i < len && text[i] === '"') i++;
      continue;
    }
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/**
 * Split a Swift argument list at top-level commas (outside nested `()`, `[]`, `{}`, and strings).
 */
function splitSwiftTopLevelArgs(argBody) {
  const args = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let start = 0;
  const len = argBody.length;

  for (let i = 0; i < len; i++) {
    const ch = argBody[i];
    if (ch === '"') {
      if (argBody.slice(i, i + 3) === '"""') {
        i += 3;
        while (i < len && argBody.slice(i, i + 3) !== '"""') {
          i += argBody[i] === "\\" && i + 1 < len ? 2 : 1;
        }
        i += 2;
        continue;
      }
      i++;
      while (i < len && argBody[i] !== '"' && argBody[i] !== "\n" && argBody[i] !== "\r") {
        i += argBody[i] === "\\" && i + 1 < len ? 2 : 1;
      }
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth++;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      args.push(argBody.slice(start, i));
      start = i + 1;
    }
  }
  args.push(argBody.slice(start));
  return args;
}

/**
 * Parse `.target(...)`, `.executableTarget(...)`, `.testTarget(...)`, `.macro(...)`, `.plugin(...)`
 * definitions from a `Package.swift` file.
 */
function parseSwiftPackageTargets(pkgPathAbs, targetRoot) {
  let raw = "";
  try {
    raw = fs.readFileSync(pkgPathAbs, "utf8");
  } catch {
    return [];
  }
  const masked = maskCStyle(raw, ".swift", { maskStrings: false });
  const pkgDirAbs = path.dirname(pkgPathAbs);
  const targets = [];

  const targetCallRe = /\.(target|executableTarget|testTarget|macro|plugin)\s*\(/g;
  let m;
  while ((m = targetCallRe.exec(masked)) !== null) {
    const kind = m[1];
    const openParenIdx = m.index + m[0].length - 1;
    const closeParenIdx = findMatchingParen(masked, openParenIdx);
    if (closeParenIdx === -1) continue;

    const body = masked.slice(openParenIdx + 1, closeParenIdx);
    const topArgs = splitSwiftTopLevelArgs(body);

    let targetName = "";
    let customPath = "";
    for (const rawArg of topArgs) {
      const arg = rawArg.trim();
      if (!arg) continue;
      const nameMatch = arg.match(/^name\s*:\s*"([^"]+)"$/);
      if (nameMatch) {
        targetName = nameMatch[1].trim();
        continue;
      }
      const pathMatch = arg.match(/^path\s*:\s*"([^"]+)"$/);
      if (pathMatch) {
        customPath = pathMatch[1].trim();
      }
    }

    if (!targetName) continue;

    const defaultPrefix =
      kind === "testTarget" ? "Tests" : kind === "plugin" ? "Plugins" : "Sources";
    const relFromPkg = customPath || `${defaultPrefix}/${targetName}`;
    const resolvedAbs = path.resolve(pkgDirAbs, relFromPkg);
    const resolvedRel = normalizeRelPath(path.relative(targetRoot, resolvedAbs));

    targets.push({ name: targetName, kind, resolvedRel });
  }

  return targets;
}

/**
 * Parse `module <modulePath>` from a `go.mod` file.
 */
function parseGoModModulePath(goModAbs) {
  let raw = "";
  try {
    raw = fs.readFileSync(goModAbs, "utf8");
  } catch {
    return null;
  }
  const masked = maskCStyle(raw, ".go", { maskStrings: false });
  const m = masked.match(/^\s*module\s+(?:"([^"]+)"|`([^`]+)`|(\S+))/m);
  if (!m) return null;
  return (m[1] || m[2] || m[3] || "").trim() || null;
}

/**
 * Parse crate identifier(s) from a `Cargo.toml` file (`[package].name` and optional `[lib].name`).
 */
function parseCargoCrateNames(cargoTomlAbs) {
  let raw = "";
  try {
    raw = fs.readFileSync(cargoTomlAbs, "utf8");
  } catch {
    return [];
  }
  const masked = maskHashComments(raw, ".py");
  const names = new Set();
  let currentSection = "";

  for (const line of masked.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      continue;
    }
    if (currentSection === "package" || currentSection === "lib") {
      const nameMatch = trimmed.match(/^name\s*=\s*["']([^"']+)["']/);
      if (nameMatch && nameMatch[1].trim()) {
        names.add(nameMatch[1].trim().replace(/-/g, "_"));
      }
    }
  }

  return [...names];
}

/**
 * Compute dotted JVM package candidate(s) from a repo-relative layer path.
 */
function computeJvmPackages(layerRelPath) {
  const packages = new Set();
  const norm = normalizeRelPath(layerRelPath).replace(/\.(?:java|kt|kts)$/i, "");
  if (!norm) return packages;

  const stdRootMatch = norm.match(/^(?:.*\/)?src\/(?:main|test)\/(?:java|kotlin)\/(.+)$/);
  if (stdRootMatch && stdRootMatch[1]) {
    packages.add(stdRootMatch[1].replace(/\//g, "."));
  } else if (norm.startsWith("src/")) {
    const withoutSrc = norm.slice("src/".length);
    if (withoutSrc) {
      packages.add(withoutSrc.replace(/\//g, "."));
    }
  } else {
    packages.add(norm.replace(/\//g, "."));
  }

  return packages;
}

/**
 * Enrich normalized architecture layers with auto-discovered module/target/package metadata
 * from `Package.swift`, `go.mod`, `Cargo.toml`, JVM source roots, and optional `layer.modules`.
 */
export function resolveLanguageLayerMetadata(targetRoot, normalizedLayers) {
  if (!Array.isArray(normalizedLayers)) return [];
  const rootAbs = path.resolve(targetRoot);

  const swiftPkgCache = new Map();
  const goModCache = new Map();
  const cargoCache = new Map();

  for (const layer of normalizedLayers) {
    if (!layer || typeof layer !== "object") continue;
    const relPath = normalizeRelPath(layer.relPath || layer.path || "");

    const explicitModules = new Set();
    if (Array.isArray(layer.modules) || layer.modules instanceof Set) {
      for (const mod of layer.modules) {
        const cleaned = String(mod || "").trim();
        if (cleaned) explicitModules.add(cleaned);
      }
    }

    // 1. Swift (Package.swift + fallback layer name / path basename only when no target/modules matched)
    const swiftModules = new Set(explicitModules);
    let matchedSwiftTarget = false;

    const pkgSwiftAbs = findNearestFileInAncestors(rootAbs, relPath, "Package.swift");
    if (pkgSwiftAbs) {
      let targets = swiftPkgCache.get(pkgSwiftAbs);
      if (!targets) {
        targets = parseSwiftPackageTargets(pkgSwiftAbs, rootAbs);
        swiftPkgCache.set(pkgSwiftAbs, targets);
      }
      for (const t of targets) {
        if (
          t.resolvedRel === relPath ||
          (relPath && t.resolvedRel.startsWith(`${relPath}/`))
        ) {
          swiftModules.add(t.name);
          matchedSwiftTarget = true;
        }
      }
    }

    if (!matchedSwiftTarget && explicitModules.size === 0) {
      if (layer.name) swiftModules.add(String(layer.name).trim());
      const baseName = path.posix.basename(relPath).replace(/\.swift$/i, "");
      if (baseName) swiftModules.add(baseName);
    }

    // 2. Go (go.mod)
    const goImportPaths = new Set(explicitModules);
    const goModAbs = findNearestFileInAncestors(rootAbs, relPath, "go.mod");
    if (goModAbs) {
      let goModPath = goModCache.get(goModAbs);
      if (goModPath === undefined) {
        goModPath = parseGoModModulePath(goModAbs);
        goModCache.set(goModAbs, goModPath);
      }
      if (goModPath) {
        const goModDirRel = normalizeRelPath(path.relative(rootAbs, path.dirname(goModAbs)));
        let layerDirRel = relPath;
        if (/\.go$/i.test(layerDirRel)) {
          layerDirRel = path.posix.dirname(layerDirRel);
          if (layerDirRel === ".") layerDirRel = "";
        }
        const subRel = goModDirRel
          ? normalizeRelPath(path.posix.relative(goModDirRel, layerDirRel))
          : layerDirRel;
        if (subRel === "" || subRel === ".") {
          goImportPaths.add(goModPath);
        } else if (!subRel.startsWith("..")) {
          goImportPaths.add(`${goModPath}/${subRel}`);
        }
      }
    }

    // 3. Rust (Cargo.toml + crate-relative module paths)
    const rustModPaths = new Set(explicitModules);
    const cargoAbs = findNearestFileInAncestors(rootAbs, relPath, "Cargo.toml");
    let rustCargoDir = "";
    if (cargoAbs) {
      rustCargoDir = normalizeRelPath(path.relative(rootAbs, path.dirname(cargoAbs)));
      let crateNames = cargoCache.get(cargoAbs);
      if (!crateNames) {
        crateNames = parseCargoCrateNames(cargoAbs);
        cargoCache.set(cargoAbs, crateNames);
      }
      const relFromCargo = rustCargoDir
        ? normalizeRelPath(path.posix.relative(rustCargoDir, relPath))
        : relPath;
      const cleanedFromCargo = relFromCargo
        .replace(/\/mod\.rs$/i, "")
        .replace(/\/(?:lib|main)\.rs$/i, "")
        .replace(/\.rs$/i, "");

      if (cleanedFromCargo === "" || cleanedFromCargo === "." || cleanedFromCargo === "src") {
        for (const crateName of crateNames) {
          rustModPaths.add(crateName);
        }
      } else if (cleanedFromCargo.startsWith("src/")) {
        const modSuffix = cleanedFromCargo.slice("src/".length).replace(/\//g, "::");
        if (modSuffix) {
          rustModPaths.add(`crate::${modSuffix}`);
          for (const crateName of crateNames) {
            rustModPaths.add(`${crateName}::${modSuffix}`);
          }
        }
      }
    } else if (relPath.startsWith("src/")) {
      const cleaned = relPath
        .slice("src/".length)
        .replace(/\/mod\.rs$/i, "")
        .replace(/\.rs$/i, "");
      if (cleaned && cleaned !== "lib" && cleaned !== "main") {
        const modSuffix = cleaned.replace(/\//g, "::");
        rustModPaths.add(`crate::${modSuffix}`);
      }
    }

    // 4. Java / Kotlin
    const jvmPackages = computeJvmPackages(relPath);
    for (const mod of explicitModules) {
      jvmPackages.add(mod);
    }

    layer.explicitModules = explicitModules;
    layer.swiftModules = swiftModules;
    layer.goImportPaths = goImportPaths;
    layer.rustModPaths = rustModPaths;
    layer.rustCargoDir = rustCargoDir;
    layer.jvmPackages = jvmPackages;
  }

  return normalizedLayers;
}

function splitTopLevelCommas(str) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

/**
 * Expand a Rust `use` path tree (including braced groups like `crate::{a, b::{self, c as d}}`)
 * into normalized `::`-separated import specs.
 */
function expandRustUseTree(rawTree, prefix = "") {
  const trimmed = rawTree.trim().replace(/^::/, "");
  if (!trimmed) return [];

  const braceIdx = trimmed.indexOf("{");
  if (braceIdx === -1) {
    const cleaned = trimmed
      .replace(/\s+as\s+[A-Za-z_][A-Za-z0-9_]*$/, "")
      .replace(/\s+/g, "");
    if (!cleaned) return [];
    if (cleaned === "self") {
      return prefix ? [prefix] : [];
    }
    if (cleaned === "*") {
      return prefix ? [`${prefix}::*`] : [];
    }
    return [prefix ? `${prefix}::${cleaned}` : cleaned];
  }

  let depth = 0;
  let closeIdx = -1;
  for (let i = braceIdx; i < trimmed.length; i++) {
    if (trimmed[i] === "{") depth++;
    else if (trimmed[i] === "}") {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        break;
      }
    }
  }
  if (closeIdx === -1) return [];

  const head = trimmed
    .slice(0, braceIdx)
    .replace(/\s+/g, "")
    .replace(/^::|::$/g, "");
  const nextPrefix = head ? (prefix ? `${prefix}::${head}` : head) : prefix;
  const inner = trimmed.slice(braceIdx + 1, closeIdx);
  const results = [];
  for (const part of splitTopLevelCommas(inner)) {
    results.push(...expandRustUseTree(part, nextPrefix));
  }
  return results;
}

/**
 * Extract module imports for Python, JS/TS, Swift, Go, Rust, Java/Kotlin, and C/C++/ObjC.
 * Returns objects shaped `{ type, spec, displaySpec, lineNum }`.
 */
export function extractMultiLangImports(content, relFile, fallbackExtractPyJs) {
  if (typeof content !== "string" || !content) return [];
  const ext = getFileExt(relFile);

  if (ext === ".py" || JS_TS_EXTS.has(ext)) {
    if (typeof fallbackExtractPyJs === "function") {
      return fallbackExtractPyJs(content, ext === ".py");
    }
    return [];
  }

  const imports = [];

  if (ext === ".swift") {
    const masked = maskCStyle(content, ".swift", { maskStrings: true });
    const swiftImportRe =
      /(?:^|(?<=[\r\n;]))[ \t]*((?:@[A-Za-z_][A-Za-z0-9_]*[ \t]+)*(?:(?:public|internal|package|fileprivate|private)[ \t]+)?import[ \t]+(?:(?:struct|class|enum|protocol|func|var|let|typealias|actor)[ \t]+)?([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*))/g;
    let m;
    while ((m = swiftImportRe.exec(masked)) !== null) {
      const fullStmt = m[1].trim();
      const targetPath = m[2].trim();
      const moduleName = targetPath.split(".")[0];
      if (!moduleName) continue;
      const stmtIdx = m.index + m[0].indexOf(m[1]);
      const lineNum = lineNumberAt(masked, stmtIdx);
      imports.push({
        type: "swift",
        spec: moduleName,
        displaySpec: fullStmt,
        lineNum,
      });
    }
    return imports;
  }

  if (ext === ".go") {
    const masked = maskCStyle(content, ".go", { maskStrings: true });

    // 1. Grouped `import ( ... )` blocks
    const groupedRe = /(?:^|(?<=[\r\n;]))[ \t]*import[ \t]*\(/g;
    let gm;
    while ((gm = groupedRe.exec(masked)) !== null) {
      const openIdx = gm.index + gm[0].length - 1;
      const closeIdx = masked.indexOf(")", openIdx + 1);
      if (closeIdx === -1) continue;
      const blockStart = openIdx + 1;
      const blockMasked = masked.slice(blockStart, closeIdx);
      const entryRe =
        /(?:^|(?<=[\r\n;]))[ \t]*(?:(?:[A-Za-z_][A-Za-z0-9_]*|\.)[ \t]+)?(["`])([^"`\r\n]*)\1/g;
      let em;
      while ((em = entryRe.exec(blockMasked)) !== null) {
        const specLen = em[2].length;
        const specStart = blockStart + em.index + em[0].length - 1 - specLen;
        const pkgPath = content.slice(specStart, specStart + specLen).trim();
        if (pkgPath) {
          const lineNum = lineNumberAt(masked, specStart);
          imports.push({
            type: "go",
            spec: pkgPath,
            displaySpec: pkgPath,
            lineNum,
          });
        }
      }
    }

    // 2. Single-line `import [alias] "pkg/path"`
    const singleRe =
      /(?:^|(?<=[\r\n;]))[ \t]*import[ \t]+(?:(?:[A-Za-z_][A-Za-z0-9_]*|\.)[ \t]+)?(["`])([^"`\r\n]*)\1/g;
    let sm;
    while ((sm = singleRe.exec(masked)) !== null) {
      const specLen = sm[2].length;
      const specStart = sm.index + sm[0].length - 1 - specLen;
      const pkgPath = content.slice(specStart, specStart + specLen).trim();
      if (pkgPath) {
        const lineNum = lineNumberAt(masked, specStart);
        imports.push({
          type: "go",
          spec: pkgPath,
          displaySpec: pkgPath,
          lineNum,
        });
      }
    }
    return imports;
  }

  if (ext === ".rs") {
    const masked = maskCStyle(content, ".rs", { maskStrings: true });

    // 1. `use <tree>;`
    const useRe = /(?:^|(?<=[\r\n;{}]))[ \t]*(?:pub(?:\s*\([^)]*\))?\s+)?use[ \t]+([^;]+);/g;
    let um;
    while ((um = useRe.exec(masked)) !== null) {
      const kwIdx = um.index + um[0].search(/\buse\b/);
      const lineNum = lineNumberAt(masked, kwIdx);
      const expanded = expandRustUseTree(um[1]);
      for (const spec of expanded) {
        imports.push({
          type: "rust",
          spec,
          displaySpec: spec,
          lineNum,
        });
      }
    }

    // 2. `extern crate <name>;`
    const externRe =
      /(?:^|(?<=[\r\n;{}]))[ \t]*(?:pub(?:\s*\([^)]*\))?\s+)?extern[ \t]+crate[ \t]+([A-Za-z_][A-Za-z0-9_]*)(?:[ \t]+as[ \t]+[A-Za-z_][A-Za-z0-9_]*)?[ \t]*;/g;
    let exm;
    while ((exm = externRe.exec(masked)) !== null) {
      const kwIdx = exm.index + exm[0].search(/\bextern\b/);
      const lineNum = lineNumberAt(masked, kwIdx);
      const crateName = exm[1].trim();
      imports.push({
        type: "rust",
        spec: crateName,
        displaySpec: `extern crate ${crateName}`,
        lineNum,
      });
    }

    // 3. `mod <name>;` (external module file declaration)
    const modRe =
      /(?:^|(?<=[\r\n;{}]))[ \t]*(?:pub(?:\s*\([^)]*\))?\s+)?mod[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*;/g;
    let mm;
    while ((mm = modRe.exec(masked)) !== null) {
      const kwIdx = mm.index + mm[0].search(/\bmod\b/);
      const lineNum = lineNumberAt(masked, kwIdx);
      const modName = mm[1].trim();
      imports.push({
        type: "rust",
        spec: modName,
        displaySpec: `mod ${modName}`,
        kind: "mod",
        lineNum,
      });
    }

    return imports;
  }

  if (JVM_EXTS.has(ext)) {
    const masked = maskCStyle(content, ext, { maskStrings: true });
    const jvmRe =
      /(?:^|(?<=[\r\n;]))[ \t]*import[ \t]+(?:static[ \t]+)?([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*(?:\.\*)?)(?:[ \t]+as[ \t]+[A-Za-z_][A-Za-z0-9_]*)?[ \t]*(?:;|$|(?=\r?\n))/gm;
    let jm;
    while ((jm = jvmRe.exec(masked)) !== null) {
      const spec = jm[1].trim();
      if (!spec) continue;
      const kwIdx = jm.index + jm[0].search(/\bimport\b/);
      const lineNum = lineNumberAt(masked, kwIdx);
      imports.push({
        type: "jvm",
        spec,
        displaySpec: spec,
        lineNum,
      });
    }
    return imports;
  }

  if (C_LIKE_EXTS.has(ext)) {
    const masked = maskCStyle(content, ext, { maskStrings: true });
    const incRe = /(?:^|(?<=[\r\n]))[ \t]*#[ \t]*(?:include|import)[ \t]*"([^"\r\n]*)"/g;
    let cm;
    while ((cm = incRe.exec(masked)) !== null) {
      const specLen = cm[1].length;
      const specStart = cm.index + cm[0].length - 1 - specLen;
      const spec = content.slice(specStart, specStart + specLen).trim();
      if (spec) {
        const lineNum = lineNumberAt(masked, specStart);
        imports.push({
          type: "c",
          spec,
          displaySpec: spec,
          lineNum,
        });
      }
    }
    return imports;
  }

  return imports;
}

function matchesPathBoundary(candidateRel, layerRelPath, strippedLayerRel) {
  const normCand = normalizeRelPath(candidateRel);
  if (!normCand || !layerRelPath) return false;
  if (normCand === layerRelPath || normCand.startsWith(`${layerRelPath}/`)) {
    return true;
  }
  if (
    strippedLayerRel &&
    strippedLayerRel !== layerRelPath &&
    (normCand === strippedLayerRel || normCand.startsWith(`${strippedLayerRel}/`))
  ) {
    return true;
  }
  return false;
}

/**
 * Determine whether a multi-language import (`swift`, `go`, `rust`, `jvm`, `c`)
 * targets `otherLayer` (enriched by `resolveLanguageLayerMetadata`).
 */
export function doesImportHitLayer(imp, otherLayer, fileAbs, targetRoot) {
  if (!imp || !otherLayer || typeof imp.spec !== "string" || !imp.spec) {
    return false;
  }

  const spec = imp.spec;
  const otherRel = normalizeRelPath(otherLayer.relPath || otherLayer.path || "");
  const rootAbs = targetRoot ? path.resolve(targetRoot) : process.cwd();

  if (imp.type === "swift") {
    if (otherLayer.swiftModules instanceof Set) {
      return otherLayer.swiftModules.has(spec);
    }
    const baseName = path.posix.basename(otherRel).replace(/\.swift$/i, "");
    return spec === otherLayer.name || (Boolean(baseName) && spec === baseName);
  }

  if (imp.type === "go") {
    if (otherLayer.goImportPaths instanceof Set) {
      for (const pkg of otherLayer.goImportPaths) {
        if (spec === pkg || spec.startsWith(`${pkg}/`)) {
          return true;
        }
      }
    }
    if (otherLayer.explicitModules instanceof Set) {
      for (const mod of otherLayer.explicitModules) {
        if (spec === mod || spec.startsWith(`${mod}/`)) {
          return true;
        }
      }
    }
    if (spec.startsWith("./") || spec.startsWith("../")) {
      const resolvedRel = normalizeRelPath(
        path.relative(rootAbs, path.resolve(path.dirname(fileAbs), spec))
      );
      return matchesPathBoundary(resolvedRel, otherRel, "");
    }
    return false;
  }

  if (imp.type === "rust") {
    const otherModRel = otherRel.replace(/\/mod\.rs$/i, "").replace(/\.rs$/i, "");
    const relFile = fileAbs ? normalizeRelPath(path.relative(rootAbs, fileAbs)) : "";

    // 1. `mod <name>;` external child module declaration
    if (imp.kind === "mod" || String(imp.displaySpec || "").startsWith("mod ")) {
      if (!fileAbs) return false;
      const fileBase = path.basename(fileAbs);
      const childBaseDir =
        fileBase === "lib.rs" || fileBase === "main.rs" || fileBase === "mod.rs"
          ? path.dirname(fileAbs)
          : path.join(path.dirname(fileAbs), fileBase.replace(/\.rs$/i, ""));
      const candidates = [
        path.relative(rootAbs, path.join(childBaseDir, spec)),
        path.relative(rootAbs, path.join(childBaseDir, `${spec}.rs`)),
        path.relative(rootAbs, path.join(childBaseDir, spec, "mod.rs")),
      ];
      return candidates.some((cand) => matchesPathBoundary(cand, otherRel, otherModRel));
    }

    // 2. Relative `super::...` or `self::...` paths
    if (spec === "super" || spec.startsWith("super::") || spec === "self" || spec.startsWith("self::")) {
      if (!relFile) return false;
      const isDirModFile =
        /(?:^|\/)(?:mod|lib|main)\.rs$/i.test(relFile);
      const currentModRel = isDirModFile
        ? normalizeRelPath(path.posix.dirname(relFile))
        : relFile.replace(/\.rs$/i, "");
      const curSegments =
        currentModRel && currentModRel !== "." ? currentModRel.split("/").filter(Boolean) : [];

      const parts = spec.split("::").filter(Boolean);
      let idx = 0;
      if (parts[0] === "self") {
        idx = 1;
      } else {
        while (idx < parts.length && parts[idx] === "super") {
          if (curSegments.length > 0) curSegments.pop();
          idx++;
        }
      }
      const tailParts = parts.slice(idx).filter((p) => p !== "*");
      const resolvedRel = [...curSegments, ...tailParts].join("/");
      return matchesPathBoundary(resolvedRel, otherRel, otherModRel);
    }

    // 3. Crate-scoped (`crate::...`) and named-crate (`my_crate::...`) paths
    if (otherLayer.rustModPaths instanceof Set) {
      const cargoDir = normalizeRelPath(otherLayer.rustCargoDir || "");
      const inSameCargoCrate =
        !cargoDir ||
        !relFile ||
        relFile === cargoDir ||
        relFile.startsWith(`${cargoDir}/`);

      for (const modPath of otherLayer.rustModPaths) {
        if (modPath.startsWith("crate::") && !inSameCargoCrate) {
          continue;
        }
        if (spec === modPath || spec.startsWith(`${modPath}::`)) {
          return true;
        }
      }
    }

    return false;
  }

  if (imp.type === "jvm") {
    const pkgs =
      otherLayer.jvmPackages instanceof Set
        ? otherLayer.jvmPackages
        : computeJvmPackages(otherRel);
    for (const pkg of pkgs) {
      if (spec === pkg || spec.startsWith(`${pkg}.`)) {
        return true;
      }
    }
    return false;
  }

  if (imp.type === "c") {
    const strippedOther = otherRel.replace(/\.(?:c|cc|cpp|cxx|h|hpp|m|mm)$/i, "");
    const cleanSpec = normalizeRelPath(spec);
    const candidates = [cleanSpec];
    if (fileAbs) {
      candidates.push(
        normalizeRelPath(path.relative(rootAbs, path.resolve(path.dirname(fileAbs), spec)))
      );
    }
    if (!spec.startsWith(".")) {
      candidates.push(`src/${cleanSpec}`, `include/${cleanSpec}`);
    }
    if (candidates.some((cand) => matchesPathBoundary(cand, otherRel, strippedOther))) {
      return true;
    }
    if (otherLayer.explicitModules instanceof Set) {
      for (const mod of otherLayer.explicitModules) {
        if (cleanSpec === mod || cleanSpec.startsWith(`${mod}/`)) {
          return true;
        }
      }
    }
    return false;
  }

  return false;
}

/**
 * Determine whether a file is a Go, Rust, Swift, or JVM test file subject to multi-language TST001 checks.
 */
export function isMultiLangTestFile(relFile, baseName) {
  const normRel = normalizeRelPath(relFile);
  const name = String(baseName || path.posix.basename(normRel));

  if (/_test\.go$/i.test(name)) return true;
  if (/Tests?\.swift$/i.test(name)) return true;
  if (/(?:^|\/)tests\/.*\.swift$/i.test(normRel)) return true;
  if (/(?:^|\/)tests\/.*\.rs$/i.test(normRel) || /_test\.rs$/i.test(name)) return true;
  if (/(?:Test|Tests|Spec)\.(?:java|kt|kts)$/i.test(name)) return true;
  return false;
}

/**
 * Enforce TST001 anti-phase/step/stage/sprint/iter/numbered naming on Go `*_test.go`,
 * Rust `tests/*.rs`, Swift `*Tests.swift`, and JVM test files.
 * Returns `true` if a TST001 diagnostic was emitted.
 */
export function checkMultiLangTestNaming(relFile, baseName, addDiag) {
  const normRel = normalizeRelPath(relFile);
  const name = String(baseName || path.posix.basename(normRel));
  if (!isMultiLangTestFile(normRel, name)) {
    return false;
  }

  let stem = name;
  if (/_test\.go$/i.test(name)) {
    stem = name.replace(/_test\.go$/i, "");
  } else if (/Tests?\.swift$/i.test(name)) {
    stem = name.replace(/Tests?\.swift$/i, "");
  } else if (/\.swift$/i.test(name)) {
    stem = name.replace(/\.swift$/i, "");
  } else if (/_test\.rs$/i.test(name)) {
    stem = name.replace(/_test\.rs$/i, "");
  } else if (/\.rs$/i.test(name)) {
    stem = name.replace(/\.rs$/i, "");
  } else if (/(?:Test|Tests|Spec)\.(?:java|kt|kts)$/i.test(name)) {
    stem = name.replace(/(?:Test|Tests|Spec)\.(?:java|kt|kts)$/i, "");
  }

  const isPhaseOrNumberNamed =
    /^(?:test[_-]?)?(?:phase|step|stage|part|iter|iteration|sprint|wave|round)[_-]?\d+(?:$|[._-]|[A-Z])/i.test(
      stem
    ) ||
    /(?:^|[_.-])(?:phase|step|stage|part|iter|iteration|sprint|wave|round)[_-]?\d+(?:$|[_.-])/i.test(
      stem
    ) ||
    /^test[_-]?\d+(?:$|[._-])/i.test(stem) ||
    /^\d+(?:$|[_.-])/.test(stem);

  if (isPhaseOrNumberNamed) {
    if (typeof addDiag === "function") {
      addDiag(
        "TST001",
        normRel || name,
        1,
        `Test file '${name}' uses phase/step/sequence naming; name test files by domain capability (e.g., '<domain>_test.go', '<Domain>Tests.swift', or 'tests/<domain>.rs').`
      );
    }
    return true;
  }

  return false;
}
