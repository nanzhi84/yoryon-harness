import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ALLOWED_DOCS_CONFIG_KEYS = new Set(["allowlist", "budgets"]);
const ALLOWED_ALLOWLIST_SLOTS = new Set(["standards", "runbooks", "reference"]);
const ALLOWED_BUDGET_SLOTS = new Set(["adr", "standards", "runbooks", "reference"]);
const ALLOWED_BUDGET_METRICS = new Set(["maxFiles", "maxLines", "maxBytes"]);
const GOVERNED_DOC_SLOTS = ["standards", "runbooks", "reference"];
const BUDGET_DOC_SLOTS = ["adr", "standards", "runbooks", "reference"];

export const DOC_RULES = {
  CFG002: {
    code: "CFG002",
    title: "Unauthorized modification of protected .agents/harness.json",
    summary:
      "Blocks creating, modifying, or deleting `.agents/harness.json` relative to Git `HEAD` without explicit human authorization.",
    fix: "STOP: Do NOT bypass this guard or set `HARNESS_ALLOW_PROTECTED=1` on your own. Revert `.agents/harness.json` (`git checkout HEAD -- .agents/harness.json`, or delete an unauthorized untracked file) and ask the user for explicit approval first. Only after explicit user consent may the change be applied with `HARNESS_ALLOW_PROTECTED=1`.",
  },
  ADR003: {
    code: "ADR003",
    title: "ADR document missing required template structure",
    summary:
      "Validates that ADR documents (excluding `docs/adr/TEMPLATE.md`) follow `docs/adr/TEMPLATE.md`: `# ADR-NNNN:` H1 heading matching the 4-digit filename prefix, non-empty Status/状态 and YYYY-MM-DD Date/日期 metadata, and non-empty Context, Decision, and Consequences sections.",
    fix: "Align the ADR with `docs/adr/TEMPLATE.md` (or create it with `harness adr new <slug>`): include `# ADR-NNNN: <Title>`, Status/Date (`YYYY-MM-DD`) metadata, and non-empty Context (背景/上下文), Decision (决策), and Consequences (影响/后果) sections.",
  },
  DOC001: {
    code: "DOC001",
    title: "Document not declared in docs.allowlist in .agents/harness.json",
    summary:
      "Enforces default-deny explicit allowlisting for files in `docs/standards/`, `docs/runbooks/`, and `docs/reference/` (excluding `docs/reference/INDEX.md`, `.gitkeep`, and `.DS_Store`) against `docs.allowlist.<slot>` in `.agents/harness.json`. Cannot be suppressed with `harness-ignore`.",
    fix: "Do NOT self-edit `.agents/harness.json` to bypass this rule. Remove transient files or move working notes to `work/`, or ask the user for explicit approval to add the file to `docs.allowlist.<slot>` in `.agents/harness.json`.",
  },
  DOC002: {
    code: "DOC002",
    title: "Process, dated, version-delta, or supplement document forbidden in docs/",
    summary:
      "Forbids process reports, dated logs, phase/stage artifacts, version-delta snapshots, and supplement/addendum documents inside long-lived `docs/standards/`, `docs/runbooks/`, and `docs/reference/` directories.",
    fix: "Process docs, acceptance reports, dated logs, and version supplements do not belong in long-lived `docs/` — delete them or keep them in `work/`, PR descriptions, or Issues. Update living core standards in place under `docs/standards/` instead.",
  },
  DOC003: {
    code: "DOC003",
    title: "Document slot or file exceeds configured docs.budgets limit",
    summary:
      "Enforces optional per-slot budgets configured under `docs.budgets.<slot>` (`adr`, `standards`, `runbooks`, `reference`) in `.agents/harness.json` (`maxFiles`, `maxLines`, `maxBytes`).",
    fix: "Consolidate, trim, or archive documents to stay within the configured `docs.budgets` limits, or ask the user for approval before updating `docs.budgets` in `.agents/harness.json`.",
  },
};

export const UPDATED_DIR001_RULE = {
  code: "DIR001",
  title: "Unauthorized file or directory in repository root or docs/",
  summary:
    "Enforces the directory allowlist for `docs/` (`adr/`, `standards/`, `runbooks/`, `reference/` only; no top-level files such as `docs/README.md` or non-standard subdirectories such as `docs/architecture/` or `docs/spec/`) and repository root (standard facade docs, engineering configs, and minimal universal workspace directories; project/framework directories require `rootAllowlist` in `.agents/harness.json`). Explicitly forbids `CHANGELOG.md`, `docs/spec/`, `docs/architecture/`, `docs/README.md`, stray binary files (`.png`, `.jpg`, `.pdf`, `.zip`, etc.), temporary scripts, and non-standard `docs/` subdirectories.",
  fix: "Move or remove the unauthorized file/directory, or declare project-specific root entries under `rootAllowlist` in `.agents/harness.json`.",
};

export const UPDATED_REF002_RULE = {
  code: "REF002",
  title: "In-place modification of frozen docs/reference/ file",
  summary:
    "Blocks in-place modifications to already-committed frozen external reference files under `docs/reference/` (excluding `docs/reference/INDEX.md`) across staged and unstaged Git diffs.",
  fix: "Revert the in-place edit (`git checkout HEAD -- <path>`). Living project standards belong in `docs/standards/` (edited in place), not `docs/reference/`. Only modify a frozen external reference after explicit user approval using `HARNESS_ALLOW_PROTECTED=1`.",
};

export function formatRef002Message(relFile) {
  return `Frozen external reference file '${relFile}' was modified in place after commit; revert it or maintain living project standards in place under 'docs/standards/'.`;
}

function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function isStringArray(val) {
  return Array.isArray(val) && val.every((item) => typeof item === "string");
}

function isNonNegativeInt(val) {
  return typeof val === "number" && Number.isFinite(val) && Number.isInteger(val) && val >= 0;
}

function fallbackMatchGlob(relPath, pattern) {
  if (!relPath || !pattern) return false;
  const normPath = relPath.split(path.sep).join("/").replace(/^\/+|\/+$/g, "");
  const normPat = String(pattern).trim().split(path.sep).join("/").replace(/^\/+|\/+$/g, "");
  if (!normPat) return false;

  if (!/[*?[\]]/.test(normPat)) {
    return normPath === normPat || normPath.startsWith(`${normPat}/`);
  }
  if (normPat.endsWith("/**")) {
    const prefix = normPat.slice(0, -3);
    if (normPath === prefix || normPath.startsWith(`${prefix}/`)) {
      return true;
    }
  }

  let regexStr = "^";
  for (let i = 0; i < normPat.length; i++) {
    const ch = normPat[i];
    if (ch === "*") {
      if (normPat[i + 1] === "*") {
        if (normPat[i + 2] === "/") {
          regexStr += "(?:.+/)?";
          i += 2;
        } else {
          regexStr += ".*";
          i += 1;
        }
      } else {
        regexStr += "[^/]*";
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  regexStr += "$";
  try {
    return new RegExp(regexStr).test(normPath);
  } catch {
    return false;
  }
}

function maskInlineCode(line) {
  return line.replace(/`+[^`]*`+/g, (m) => " ".repeat(m.length));
}

function maskMarkdownCodeFencesPreserveLines(content) {
  const lines = content.split(/\r?\n/);
  const out = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    if (!inFence) {
      const openMatch = line.match(/^\s*(`{3,}|~{3,})/);
      if (openMatch) {
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        out.push("");
        continue;
      }
      out.push(line);
      continue;
    }

    const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
    if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
      inFence = false;
      fenceChar = "";
      fenceLen = 0;
    }
    out.push("");
  }

  return out.join("\n");
}

function stripHtmlCommentsPreserveLines(text) {
  return text.replace(/<!--[\s\S]*?-->/g, (match) => match.replace(/[^\r\n]/g, ""));
}

function hasMarkdownRuleSuppression(content, ruleCode) {
  const lines = content.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const rawLine of lines) {
    if (!inFence) {
      const openMatch = rawLine.match(/^\s*(`{3,}|~{3,})/);
      if (openMatch) {
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        continue;
      }
    } else {
      const closeMatch = rawLine.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    const masked = maskInlineCode(rawLine);
    const supRe = /<!--\s*harness-ignore\b([\s\S]*?)-->/g;
    let supMatch;
    while ((supMatch = supRe.exec(masked)) !== null) {
      const body = supMatch[1].trim();
      const parsed = body.match(/^([A-Z]{3}\d{3})\s*:\s*(.+)$/);
      if (parsed && parsed[1] === ruleCode && parsed[2].trim().length > 0) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Validate optional `parsed.docs` configuration in `.agents/harness.json`.
 * Pushes clear CFG001 issue strings into `issues`.
 */
export function validateDocsConfig(parsed, issues) {
  if (!isPlainObject(parsed) || parsed.docs === undefined) {
    return issues;
  }

  if (!isPlainObject(parsed.docs)) {
    issues.push("Field 'docs' in '.agents/harness.json' must be an object.");
    return issues;
  }

  for (const dKey of Object.keys(parsed.docs)) {
    if (!ALLOWED_DOCS_CONFIG_KEYS.has(dKey)) {
      issues.push(
        `Unknown key 'docs.${dKey}' in '.agents/harness.json'. Allowed keys: allowlist, budgets.`
      );
    }
  }

  if (parsed.docs.allowlist !== undefined) {
    if (!isPlainObject(parsed.docs.allowlist)) {
      issues.push("Field 'docs.allowlist' in '.agents/harness.json' must be an object.");
    } else {
      for (const slotKey of Object.keys(parsed.docs.allowlist)) {
        if (!ALLOWED_ALLOWLIST_SLOTS.has(slotKey)) {
          issues.push(
            `Unknown key 'docs.allowlist.${slotKey}' in '.agents/harness.json'. Allowed keys: standards, runbooks, reference.`
          );
          continue;
        }
        const entries = parsed.docs.allowlist[slotKey];
        if (entries !== undefined && !isStringArray(entries)) {
          issues.push(
            `Field 'docs.allowlist.${slotKey}' in '.agents/harness.json' must be an array of strings.`
          );
        }
      }
    }
  }

  if (parsed.docs.budgets !== undefined) {
    if (!isPlainObject(parsed.docs.budgets)) {
      issues.push("Field 'docs.budgets' in '.agents/harness.json' must be an object.");
    } else {
      for (const slotKey of Object.keys(parsed.docs.budgets)) {
        if (!ALLOWED_BUDGET_SLOTS.has(slotKey)) {
          issues.push(
            `Unknown key 'docs.budgets.${slotKey}' in '.agents/harness.json'. Allowed keys: adr, standards, runbooks, reference.`
          );
          continue;
        }
        const slotBudget = parsed.docs.budgets[slotKey];
        if (slotBudget === undefined) continue;
        if (!isPlainObject(slotBudget)) {
          issues.push(
            `Field 'docs.budgets.${slotKey}' in '.agents/harness.json' must be an object.`
          );
          continue;
        }
        for (const metricKey of Object.keys(slotBudget)) {
          if (!ALLOWED_BUDGET_METRICS.has(metricKey)) {
            issues.push(
              `Unknown key 'docs.budgets.${slotKey}.${metricKey}' in '.agents/harness.json'. Allowed keys: maxFiles, maxLines, maxBytes.`
            );
            continue;
          }
          const val = slotBudget[metricKey];
          if (val !== undefined && !isNonNegativeInt(val)) {
            issues.push(
              `Field 'docs.budgets.${slotKey}.${metricKey}' in '.agents/harness.json' must be a non-negative finite integer.`
            );
          }
        }
      }
    }
  }

  return issues;
}

/**
 * CFG002: Protect `.agents/harness.json` against unauthorized creation, modification, or deletion.
 */
export function checkProtectedHarnessConfig(targetRoot, addDiag) {
  if (
    process.env.HARNESS_ALLOW_PROTECTED === "1" ||
    process.env.HARNESS_ALLOW_PROTECTED_CONFIG === "1"
  ) {
    return;
  }

  if (!fs.existsSync(path.join(targetRoot, ".git"))) {
    return;
  }

  const headCheck = spawnSync("git", ["rev-parse", "--verify", "HEAD"], {
    cwd: targetRoot,
    encoding: "utf8",
    timeout: 5000,
  });
  if (headCheck.status !== 0) {
    return;
  }

  const targetRel = ".agents/harness.json";
  const runGitPathProbe = (args) => {
    const res = spawnSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd: targetRoot,
      encoding: "utf8",
      timeout: 5000,
    });
    if (res.status !== 0 || typeof res.stdout !== "string" || !res.stdout) {
      return false;
    }
    return res.stdout
      .split("\0")
      .filter(Boolean)
      .some((entry) => entry.split(path.sep).join("/") === targetRel);
  };

  const hasStagedDiff = runGitPathProbe([
    "diff",
    "--name-only",
    "--cached",
    "HEAD",
    "-z",
    "--",
    targetRel,
  ]);
  const hasHeadDiff = runGitPathProbe([
    "diff",
    "--name-only",
    "HEAD",
    "-z",
    "--",
    targetRel,
  ]);
  const hasWorktreeDiff = runGitPathProbe([
    "diff",
    "--name-only",
    "-z",
    "--",
    targetRel,
  ]);
  const hasUntracked = runGitPathProbe([
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    targetRel,
  ]);

  if (!hasStagedDiff && !hasHeadDiff && !hasWorktreeDiff && !hasUntracked) {
    return;
  }

  const configAbs = path.join(targetRoot, ".agents", "harness.json");
  const existedInHead =
    spawnSync("git", ["cat-file", "-e", `HEAD:${targetRel}`], {
      cwd: targetRoot,
      encoding: "utf8",
      timeout: 5000,
    }).status === 0;

  let changeAction = "modified";
  if (!existedInHead) {
    changeAction = "created";
  } else if (!fs.existsSync(configAbs)) {
    changeAction = "deleted";
  }

  addDiag(
    "CFG002",
    targetRel,
    1,
    `Protected configuration '${targetRel}' was ${changeAction} without human authorization. Do NOT bypass this check or set HARNESS_ALLOW_PROTECTED=1 on your own — revert '${targetRel}' and ask the user for explicit approval first.`,
    DOC_RULES.CFG002.fix
  );
}

const ADR_REQUIRED_SECTIONS = [
  {
    key: "context",
    label: "Context (背景/上下文)",
    pattern: /背景|上下文|Context/i,
  },
  {
    key: "decision",
    label: "Decision (决策)",
    pattern: /决策|Decision/i,
  },
  {
    key: "consequences",
    label: "Consequences (影响/后果)",
    pattern: /影响|后果|Consequences/i,
  },
];

const ADR_STATUS_LINE_RE =
  /^\s*(?:[-*+>]\s*)?(?:\*\*|__)?(?:状态|Status)(?:\s*(?:[（(]\s*(?:Status|状态)\s*[)）]|[/／]\s*(?:Status|状态)))?(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*(.*)$/i;

const ADR_DATE_LINE_RE =
  /^\s*(?:[-*+>]\s*)?(?:\*\*|__)?(?:日期|Date)(?:\s*(?:[（(]\s*(?:Date|日期)\s*[)）]|[/／]\s*(?:Date|日期)))?(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?\s*(.*)$/i;

const ISO_DATE_RE = /\b\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/;

function scanAdrSections(rawLines, visibleLines) {
  const sections = [];
  const openStack = [];

  for (let i = 0; i < rawLines.length; i++) {
    const headingMatch = visibleLines[i].match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();

      while (openStack.length > 0 && openStack[openStack.length - 1].level >= level) {
        openStack.pop();
      }
      for (const parent of openStack) {
        parent.bodyLines.push(rawLines[i]);
      }

      if (level === 2 || level === 3) {
        const sec = { level, text, lineNum: i + 1, bodyLines: [] };
        sections.push(sec);
        openStack.push(sec);
      }
      continue;
    }

    for (const sec of openStack) {
      sec.bodyLines.push(rawLines[i]);
    }
  }

  return sections;
}

/**
 * ADR003: Verify an ADR document adheres to `docs/adr/TEMPLATE.md`.
 */
export function checkAdrTemplateCompliance(relPath, filename, content, addDiag) {
  if (!filename || filename === "TEMPLATE.md") {
    return;
  }
  const nameMatch = String(filename).match(/^(\d{4})-[a-z0-9-]+\.md$/i);
  if (!nameMatch) {
    return;
  }
  const prefix = nameMatch[1];
  const cleanContent = String(content || "").replace(/^\uFEFF/, "");

  if (hasMarkdownRuleSuppression(cleanContent, "ADR003")) {
    return;
  }

  const rawLines = cleanContent.split(/\r?\n/);
  const noFences = maskMarkdownCodeFencesPreserveLines(cleanContent);
  const visible = stripHtmlCommentsPreserveLines(noFences);
  const visibleLines = visible.split("\n");

  const problems = [];

  // (a) H1 heading matching `# ADR-NNNN:` / `# ADR-NNNN ...`
  const h1Re = new RegExp(`^\\s{0,3}#\\s+ADR-${prefix}(?:[:：\\s-]|$)`, "i");
  const hasValidH1 = visibleLines.some((line) => h1Re.test(line));
  if (!hasValidH1) {
    problems.push(`missing H1 heading '# ADR-${prefix}: <Title>'`);
  }

  // (b) Status and Date (YYYY-MM-DD) metadata
  let hasStatus = false;
  let hasDate = false;
  for (const line of visibleLines) {
    if (!hasStatus) {
      const sm = line.match(ADR_STATUS_LINE_RE);
      if (sm) {
        const value = sm[1].replace(/[*_`~]+/g, "").trim();
        if (value.length > 0) {
          hasStatus = true;
        }
      }
    }
    if (!hasDate) {
      const dm = line.match(ADR_DATE_LINE_RE);
      if (dm && ISO_DATE_RE.test(dm[1])) {
        hasDate = true;
      }
    }
    if (hasStatus && hasDate) break;
  }

  if (!hasStatus) {
    problems.push("missing non-empty Status/状态 metadata");
  }
  if (!hasDate) {
    problems.push("missing valid Date/日期 (YYYY-MM-DD) metadata");
  }

  // (c) Required H2/H3 sections with non-empty body after stripping HTML comments
  const sections = scanAdrSections(rawLines, visibleLines);
  for (const req of ADR_REQUIRED_SECTIONS) {
    const matching = sections.filter((sec) => req.pattern.test(sec.text));
    if (matching.length === 0) {
      problems.push(`missing required section '${req.label}'`);
      continue;
    }
    const hasNonEmptyBody = matching.some((sec) => {
      const cleanedBody = sec.bodyLines
        .join("\n")
        .replace(/<!--[\s\S]*?-->/g, "")
        .trim();
      return cleanedBody.length > 0;
    });
    if (!hasNonEmptyBody) {
      problems.push(`empty required section '${req.label}'`);
    }
  }

  if (problems.length > 0) {
    addDiag(
      "ADR003",
      relPath,
      1,
      `ADR '${filename}' does not comply with 'docs/adr/TEMPLATE.md': ${problems.join("; ")}.`,
      DOC_RULES.ADR003.fix
    );
  }
}

const DOC002_FILENAME_CHECKS = [
  {
    label: "supplement/delta/changelog token",
    regex: /(?:^|[-_.])(?:supplement|addendum|amendment|delta|patch|changelog)(?:[-_.]|$)/i,
  },
  {
    label: "phase/stage/sprint sequence token",
    regex:
      /(?:^|[-_.])(?:phase|stage|wave|sprint|step|iter|iteration|milestone|round)[-_]?\d+(?:[-_.]|$)/i,
  },
  {
    label: "version snapshot token",
    regex: /(?:^|[-_.])v\d+(?:\.\d+)*(?:[-_.]|$)/i,
  },
  {
    label: "date stamp",
    regex:
      /(?:^|[-_.])(?:19|20)\d{2}[-_]?(?:0[1-9]|1[0-2])[-_]?(?:0[1-9]|[12]\d|3[01])(?:[-_.]|$)/,
  },
  {
    label: "process/session artifact token",
    regex:
      /(?:^|[-_.])(?:retrospective|postmortem|acceptance|handoff|walkthrough|session|journal|diary|scratch|draft|todo|progress|snapshot)(?:[-_.]|$)/i,
  },
];

const DOC002_MD_STEM_NOUN_RE =
  /(?:^|[-_.])(?:report|notes|summary|plan|proposal|analysis|investigation|checklist|audit|migration)(?:[-_.]|$)/i;

const DOC002_FORBIDDEN_H1_PATTERNS = [
  { label: "增补", regex: /增补/ },
  { label: "补丁", regex: /补丁/ },
  { label: "阶段报告/总结", regex: /阶段(?:性)?(?:报告|总结|复盘|验收|记录)/ },
  { label: "复盘记录", regex: /复盘(?:记录|报告|总结)?/ },
  { label: "验收报告", regex: /验收(?:报告|记录|总结|清单)/ },
  { label: "supplement", regex: /\bsupplement(?:al)?\b/i },
  { label: "addendum", regex: /\baddendum\b/i },
  { label: "amendment", regex: /\bamendment\b/i },
  { label: "retrospective", regex: /\bretrospective\b/i },
  { label: "postmortem", regex: /\bpost[- ]?mortem\b/i },
  { label: "acceptance report", regex: /\bacceptance\s+(?:report|checklist|summary|sign[- ]?off)\b/i },
  {
    label: "phase/stage report",
    regex:
      /\b(?:phase|stage|sprint|milestone|wave|iteration)\s*\d+\s*(?:report|summary|review|notes|plan|handoff|walkthrough)\b/i,
  },
  { label: "changelog", regex: /\bchangelog\b/i },
];

function normalizeAllowlistPattern(rawPat, slot) {
  let pat = String(rawPat || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
  const slotPrefix = `docs/${slot}/`;
  if (pat.startsWith(slotPrefix)) {
    pat = pat.slice(slotPrefix.length);
  }
  pat = pat.replace(/\/+$/, "");
  return pat;
}

function matchDoc002Filename(relToSlot, baseName, isMarkdown) {
  const stem = isMarkdown
    ? baseName.slice(0, -3)
    : baseName.includes(".")
      ? baseName.slice(0, baseName.lastIndexOf(".")) || baseName
      : baseName;

  const segments = relToSlot.split("/");
  const dirSegments = segments.slice(0, -1);

  for (const seg of dirSegments) {
    for (const check of DOC002_FILENAME_CHECKS) {
      const m = seg.match(check.regex);
      if (m) {
        return { reason: `${check.label} '${m[0].replace(/^[-_.]+|[-_.]+$/g, "")}' in path segment '${seg}'` };
      }
    }
  }

  for (const check of DOC002_FILENAME_CHECKS) {
    const m = stem.match(check.regex);
    if (m) {
      return { reason: `${check.label} '${m[0].replace(/^[-_.]+|[-_.]+$/g, "")}' in filename '${baseName}'` };
    }
  }

  if (isMarkdown) {
    const nounMatch = stem.match(DOC002_MD_STEM_NOUN_RE);
    if (nounMatch) {
      return {
        reason: `process document noun '${nounMatch[0].replace(/^[-_.]+|[-_.]+$/g, "")}' in filename '${baseName}'`,
      };
    }
  }

  return null;
}

function matchDoc002Heading(content) {
  const cleanContent = String(content || "").replace(/^\uFEFF/, "");
  const noFences = maskMarkdownCodeFencesPreserveLines(cleanContent);
  const visibleLines = stripHtmlCommentsPreserveLines(noFences).split("\n");

  for (let i = 0; i < visibleLines.length; i++) {
    const h1Match = visibleLines[i].match(/^\s{0,3}#\s+(.+?)\s*#*$/);
    if (!h1Match) continue;
    const title = h1Match[1].trim();
    for (const pat of DOC002_FORBIDDEN_H1_PATTERNS) {
      if (pat.regex.test(title)) {
        return { lineNum: i + 1, title, label: pat.label };
      }
    }
  }
  return null;
}

function countTextLines(text) {
  if (!text) return 0;
  const withoutFinalNewline = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  return withoutFinalNewline.split(/\r?\n/).length;
}

function readUtf8LineCountIfText(absPath) {
  const buf = fs.readFileSync(absPath);
  if (buf.includes(0)) {
    return null;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return countTextLines(text);
  } catch {
    return null;
  }
}

function collectGovernedSlotFiles(targetRoot, slot, { gitWorkspaceSet, gitignorePatterns, isGitIgnored }) {
  const slotDirAbs = path.join(targetRoot, "docs", slot);
  const files = [];
  if (!fs.existsSync(slotDirAbs) || !fs.statSync(slotDirAbs).isDirectory()) {
    return files;
  }

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".gitkeep" || entry.name === ".DS_Store") continue;
      const abs = path.join(dir, entry.name);
      const relToRoot = path.relative(targetRoot, abs).split(path.sep).join("/");
      if (entry.isDirectory()) {
        if (isGitIgnored(targetRoot, relToRoot, gitignorePatterns)) continue;
        walk(abs);
        continue;
      }
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      if (
        gitWorkspaceSet
          ? !gitWorkspaceSet.has(relToRoot)
          : isGitIgnored(targetRoot, relToRoot, gitignorePatterns)
      ) {
        continue;
      }
      const relToSlot = path.relative(slotDirAbs, abs).split(path.sep).join("/");
      if (slot === "reference" && relToSlot === "INDEX.md") continue;
      files.push({ abs, relToRoot, relToSlot, baseName: entry.name });
    }
  };

  walk(slotDirAbs);
  files.sort((a, b) => a.relToRoot.localeCompare(b.relToRoot));
  return files;
}

function collectActiveAdrFiles(targetRoot, { gitWorkspaceSet, gitignorePatterns, isGitIgnored }) {
  const adrDirAbs = path.join(targetRoot, "docs", "adr");
  const files = [];
  if (!fs.existsSync(adrDirAbs) || !fs.statSync(adrDirAbs).isDirectory()) {
    return files;
  }

  for (const entry of fs.readdirSync(adrDirAbs, { withFileTypes: true })) {
    if (
      entry.name === ".gitkeep" ||
      entry.name === ".DS_Store" ||
      entry.name === "TEMPLATE.md" ||
      entry.name === "superseded"
    ) {
      continue;
    }
    if (entry.isDirectory()) continue;
    const abs = path.join(adrDirAbs, entry.name);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const relToRoot = path.relative(targetRoot, abs).split(path.sep).join("/");
    if (
      gitWorkspaceSet
        ? !gitWorkspaceSet.has(relToRoot)
        : isGitIgnored(targetRoot, relToRoot, gitignorePatterns)
    ) {
      continue;
    }
    files.push({ abs, relToRoot, relToSlot: entry.name, baseName: entry.name });
  }

  files.sort((a, b) => a.relToRoot.localeCompare(b.relToRoot));
  return files;
}

/**
 * DOC001, DOC002, DOC003: Govern `docs/standards/`, `docs/runbooks/`, `docs/reference/`
 * allowlists, anti-process document naming/headings, and optional per-slot budgets.
 */
export function checkDocsGovernance(targetRoot, harnessConfig, helpers) {
  const gitWorkspaceSet = helpers?.gitWorkspaceSet ?? null;
  const gitignorePatterns = Array.isArray(helpers?.gitignorePatterns)
    ? helpers.gitignorePatterns
    : [];
  const isGitIgnored =
    typeof helpers?.isGitIgnored === "function" ? helpers.isGitIgnored : () => false;
  const matchGlob =
    typeof helpers?.matchGlob === "function" ? helpers.matchGlob : fallbackMatchGlob;
  const addDiag = helpers.addDiag;

  const docsConfig = isPlainObject(harnessConfig?.docs) ? harnessConfig.docs : {};
  const allowlistConfig = isPlainObject(docsConfig.allowlist) ? docsConfig.allowlist : {};
  const budgetsConfig = isPlainObject(docsConfig.budgets) ? docsConfig.budgets : {};

  const filesBySlot = {};

  for (const slot of GOVERNED_DOC_SLOTS) {
    const slotFiles = collectGovernedSlotFiles(targetRoot, slot, {
      gitWorkspaceSet,
      gitignorePatterns,
      isGitIgnored,
    });
    filesBySlot[slot] = slotFiles;

    const rawPatterns = Array.isArray(allowlistConfig[slot]) ? allowlistConfig[slot] : [];
    const normalizedPatterns = rawPatterns
      .filter((p) => typeof p === "string")
      .map((p) => normalizeAllowlistPattern(p, slot))
      .filter(Boolean);

    for (const file of slotFiles) {
      const { abs, relToRoot, relToSlot, baseName } = file;
      const isMarkdown = /\.md$/i.test(baseName);

      // DOC001: Explicit default-deny allowlist (intentionally NOT suppressible via harness-ignore)
      const isAllowed = normalizedPatterns.some(
        (pat) => pat === relToSlot || matchGlob(relToSlot, pat)
      );
      if (!isAllowed) {
        addDiag(
          "DOC001",
          relToRoot,
          1,
          `Document '${relToRoot}' is not listed in 'docs.allowlist.${slot}' in '.agents/harness.json'.`,
          `Do NOT self-edit '.agents/harness.json' to bypass this rule. Remove transient files or move working artifacts to 'work/'; if '${relToRoot}' is genuinely a long-lived document, ask the user for explicit approval to add '${relToSlot}' to 'docs.allowlist.${slot}' in '.agents/harness.json'.`
        );
      }

      // DOC002: Anti-process / dated / version-delta / supplement documents
      let mdContent = null;
      if (isMarkdown) {
        mdContent = fs.readFileSync(abs, "utf8");
        if (hasMarkdownRuleSuppression(mdContent, "DOC002")) {
          continue;
        }
      }

      const shouldCheckFilename = isMarkdown || slot === "standards" || slot === "runbooks";
      if (shouldCheckFilename) {
        const filenameHit = matchDoc002Filename(relToSlot, baseName, isMarkdown);
        if (filenameHit) {
          addDiag(
            "DOC002",
            relToRoot,
            1,
            `Forbidden process, dated, version-delta, or supplement document '${relToRoot}' (${filenameHit.reason}).`,
            DOC_RULES.DOC002.fix
          );
          continue;
        }
      }

      if (isMarkdown && mdContent !== null) {
        const headingHit = matchDoc002Heading(mdContent);
        if (headingHit) {
          addDiag(
            "DOC002",
            relToRoot,
            headingHit.lineNum,
            `Forbidden process or supplement document heading '# ${headingHit.title}' (matched '${headingHit.label}') in '${relToRoot}'.`,
            DOC_RULES.DOC002.fix
          );
        }
      }
    }
  }

  // DOC003: Optional budgets per slot (`adr`, `standards`, `runbooks`, `reference`)
  for (const slot of BUDGET_DOC_SLOTS) {
    const budget = budgetsConfig[slot];
    if (!isPlainObject(budget)) continue;

    const slotFiles =
      slot === "adr"
        ? collectActiveAdrFiles(targetRoot, {
            gitWorkspaceSet,
            gitignorePatterns,
            isGitIgnored,
          })
        : filesBySlot[slot] || [];

    if (isNonNegativeInt(budget.maxFiles) && slotFiles.length > budget.maxFiles) {
      addDiag(
        "DOC003",
        `docs/${slot}`,
        1,
        `Slot 'docs/${slot}/' contains ${slotFiles.length} file(s), exceeding configured 'docs.budgets.${slot}.maxFiles' limit (${budget.maxFiles}).`,
        DOC_RULES.DOC003.fix
      );
    }

    const checkBytes = isNonNegativeInt(budget.maxBytes);
    const checkLines = isNonNegativeInt(budget.maxLines);
    if (!checkBytes && !checkLines) continue;

    for (const file of slotFiles) {
      if (checkBytes) {
        const stat = fs.statSync(file.abs);
        if (stat.size > budget.maxBytes) {
          addDiag(
            "DOC003",
            file.relToRoot,
            1,
            `Document '${file.relToRoot}' is ${stat.size} bytes, exceeding configured 'docs.budgets.${slot}.maxBytes' limit (${budget.maxBytes}).`,
            DOC_RULES.DOC003.fix
          );
        }
      }

      if (checkLines) {
        const lineCount = readUtf8LineCountIfText(file.abs);
        if (lineCount !== null && lineCount > budget.maxLines) {
          addDiag(
            "DOC003",
            file.relToRoot,
            1,
            `Document '${file.relToRoot}' has ${lineCount} line(s), exceeding configured 'docs.budgets.${slot}.maxLines' limit (${budget.maxLines}).`,
            DOC_RULES.DOC003.fix
          );
        }
      }
    }
  }
}
