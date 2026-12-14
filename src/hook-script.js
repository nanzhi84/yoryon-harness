const KNOWN_LEGACY_BASES = {
  "# yoryon-harness pre-commit hook": `# yoryon-harness pre-commit hook
if command -v harness >/dev/null 2>&1; then
  harness hook run --staged
elif [ -f "./bin/harness.js" ]; then
  node ./bin/harness.js hook run --staged
fi
`,
  "# yoryon-harness reference-transaction hook": `# yoryon-harness reference-transaction hook
if [ "$1" = "committed" ]; then
  if command -v harness >/dev/null 2>&1; then
    harness clean --worktrees --quiet >/dev/null 2>&1 || true
  elif [ -f "./bin/harness.js" ]; then
    node ./bin/harness.js clean --worktrees --quiet >/dev/null 2>&1 || true
  fi
fi
`,
};

/** Replace only the owned block; preserve surrounding user bytes exactly. */
export function updateHookScript(existing, marker, snippet) {
  const endMarker = `# end ${marker.slice(2)}`;
  const starts = [...existing.matchAll(new RegExp(`^${marker}$`, "gm"))];
  if (starts.length === 0) {
    return `${existing}${existing.endsWith("\n") ? "\n" : "\n\n"}${snippet}`;
  }
  if (starts.length !== 1) throw new Error(`Ambiguous hook marker: ${marker}`);
  const start = starts[0].index;
  const tail = existing.slice(start);
  const ends = [...tail.matchAll(new RegExp(`^${endMarker}$`, "gm"))];
  let length;
  if (ends.length === 1) {
    length = ends[0].index + endMarker.length;
    if (tail[length] === "\n") length++;
  } else if (ends.length > 1) {
    throw new Error(`Ambiguous hook end marker: ${marker}`);
  } else {
    // Persisted hooks predate end markers. Recognize released snippets exactly;
    // never infer a shell block boundary from arbitrary user code.
    const endIdx = snippet.indexOf(endMarker);
    const currentWithoutEnd = endIdx !== -1 ? snippet.slice(0, endIdx) : snippet;
    const oldPath =
      'export PATH="$PWD/.venv/bin:$HOME/.local/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"\n';
    const currentPath =
      'export PATH="$PWD/.venv/bin:$PWD/node_modules/.bin:$HOME/.cargo/bin:$HOME/.local/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"\n';
    const baseBodies = [currentWithoutEnd];
    if (KNOWN_LEGACY_BASES[marker]) {
      baseBodies.push(KNOWN_LEGACY_BASES[marker]);
    }
    const candidates = baseBodies.flatMap((raw) => {
      const withoutPath = raw.replace(/^export PATH=.*\n/m, "");
      return [
        raw,
        withoutPath,
        withoutPath.replace(`${marker}\n`, `${marker}\n${oldPath}`),
        withoutPath.replace(`${marker}\n`, `${marker}\n${currentPath}`),
      ];
    });
    const variants = candidates.flatMap((body) => [
      body,
      body.replaceAll("hook run --staged", "hook run"),
      body.replaceAll("|| true", "&"),
    ]);
    const matched = variants.find((body) => tail.startsWith(body));
    if (!matched) throw new Error(`Unrecognized legacy hook; original file preserved: ${marker}`);
    length = matched.length;
  }
  return existing.slice(0, start) + snippet + tail.slice(length);
}
