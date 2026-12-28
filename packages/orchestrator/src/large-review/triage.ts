import type { FileDiff, FileKind, FileStatus, TriageResult } from "./types.js";

/** Path-based exclusion rules; first match wins. */
const EXCLUDE_RULES: Array<{ test: RegExp; reason: string }> = [
  { test: /(^|\/)package-lock\.json$/, reason: "lockfile" },
  { test: /\.lock$/i, reason: "lockfile" },
  { test: /\.snap$/i, reason: "snapshot file" },
  { test: /\.d\.ts$/i, reason: "type declaration file" },
  { test: /\.min\.js$/i, reason: "minified file" },
  { test: /(^|\/)(bin|obj|dist|node_modules)\//, reason: "build output or dependency directory" },
  { test: /\.g\.cs$/i, reason: "generated code" },
  { test: /\.Designer\.cs$/i, reason: "generated designer code" },
  { test: /(^|\/)Migrations\//, reason: "database migration" },
];

/** Ordered kind rules; first match wins. */
const KIND_RULES: Array<{ test: RegExp; kind: FileKind }> = [
  { test: /\.(spec|test)\.[jt]sx?$|Tests?\.cs$/, kind: "test" },
  { test: /Controller\.cs$|\.controller\.ts$/, kind: "controller" },
  { test: /\.component\.ts$/, kind: "component" },
  { test: /Dto\.cs$|\.dto\.ts$/, kind: "dto" },
  { test: /Repository\.cs$|\.repository\.ts$/, kind: "repository" },
  { test: /Validator\.cs$|\.validator\.ts$/, kind: "validator" },
  { test: /Service\.cs$|\.service\.ts$/, kind: "service" },
  { test: /Endpoints?\.cs$/, kind: "endpoint" },
  { test: /(^|\/)Migrations\//, kind: "migration" },
  { test: /(^|\/)appsettings[^/]*\.json$|\.(ya?ml|csproj)$/i, kind: "config" },
];

const SIMPLE_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/** Decode a git C-style quoted path (with surrounding quotes), incl. octal UTF-8 bytes. */
function unquoteGitPath(quoted: string): string {
  const inner = quoted.endsWith('"') && quoted.length > 1 ? quoted.slice(1, -1) : quoted.slice(1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== "\\" || i === inner.length - 1) {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = inner[++i];
    if (/[0-7]/.test(next)) {
      let oct = next;
      while (oct.length < 3 && /[0-7]/.test(inner[i + 1] ?? "")) oct += inner[++i];
      bytes.push(parseInt(oct, 8) & 0xff);
    } else if (next in SIMPLE_ESCAPES) {
      bytes.push(SIMPLE_ESCAPES[next]);
    } else {
      bytes.push(...Buffer.from(next, "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function quotedEnd(s: string): number {
  for (let i = 1; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === '"') return i;
  }
  return s.length - 1;
}

function stripPrefix(p: string): string {
  return /^[ab]\//.test(p) ? p.slice(2) : p;
}

/** Path from a `+++`/`rename to` value; null for /dev/null. Handles quoting and git's trailing tab. */
function pathFromMarker(value: string): string | null {
  const v = value.startsWith('"') ? unquoteGitPath(value) : value.replace(/\t.*$/, "");
  return v === "/dev/null" ? null : stripPrefix(v);
}

function pathFromGitHeader(line: string): string {
  const full = line.slice("diff --git ".length);
  if (full.startsWith('"')) {
    const second = full.slice(quotedEnd(full) + 2);
    return stripPrefix(second.startsWith('"') ? unquoteGitPath(second) : second);
  }
  const quotedB = full.indexOf(' "b/');
  if (quotedB !== -1) return stripPrefix(unquoteGitPath(full.slice(quotedB + 1)));
  const rest = full.slice("a/".length);
  const sep = " b/";
  let idx = rest.indexOf(sep);
  let fallback = idx;
  while (idx !== -1) {
    if (rest.slice(0, idx) === rest.slice(idx + sep.length)) {
      return rest.slice(0, idx);
    }
    fallback = idx;
    idx = rest.indexOf(sep, idx + 1);
  }
  return fallback === -1 ? rest : rest.slice(fallback + sep.length);
}

export function splitDiffByFile(
  diff: string,
): Array<{ path: string; diff: string; status: FileStatus }> {
  const lines = diff.split("\n");
  const chunks: string[][] = [];
  for (const line of lines) {
    if (line.startsWith("diff --git ")) chunks.push([line]);
    else if (chunks.length > 0) chunks[chunks.length - 1].push(line);
  }
  return chunks.map((chunk) => {
    let path = pathFromGitHeader(chunk[0]);
    let status: FileStatus = "modified";
    for (const line of chunk.slice(1)) {
      if (line.startsWith("@@")) break;
      if (line.startsWith("new file mode")) status = "added";
      else if (line.startsWith("deleted file mode")) status = "deleted";
      else if (line.startsWith("rename to ")) {
        status = "renamed";
        path = pathFromMarker(line.slice("rename to ".length)) ?? path;
      } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        status = "binary";
      } else if (line.startsWith("+++ ")) {
        const p = pathFromMarker(line.slice("+++ ".length));
        if (p !== null) path = p;
      }
    }
    return { path, diff: chunk.join("\n"), status };
  });
}

export function classifyFile(path: string): FileKind {
  for (const rule of KIND_RULES) if (rule.test.test(path)) return rule.kind;
  return "other";
}

export function triageDiff(diff: string): TriageResult {
  const reviewable: FileDiff[] = [];
  const excluded: TriageResult["excluded"] = [];
  for (const f of splitDiffByFile(diff)) {
    if (f.status === "binary") {
      excluded.push({ path: f.path, reason: "binary file" });
      continue;
    }
    const rule = EXCLUDE_RULES.find((r) => r.test.test(f.path));
    if (rule) {
      excluded.push({ path: f.path, reason: rule.reason });
      continue;
    }
    reviewable.push({
      path: f.path,
      diff: f.diff,
      chars: f.diff.length,
      kind: classifyFile(f.path),
      status: f.status,
    });
  }
  return { reviewable, excluded };
}

const truncMarker = (omitted: number): string => `[diff truncated: ${omitted} hunk(s) omitted]\n`;

export function truncateAtHunks(
  fileDiff: string,
  maxChars: number,
): { diff: string; truncated: boolean } {
  if (fileDiff.length <= maxChars) return { diff: fileDiff, truncated: false };
  const lines = fileDiff.split(/(?<=\n)/);
  const firstHunk = lines.findIndex((l) => l.startsWith("@@"));
  if (firstHunk === -1) {
    const room = Math.max(0, maxChars - truncMarker(0).length);
    return { diff: cutLines(lines, room) + truncMarker(0), truncated: true };
  }
  const header = lines.slice(0, firstHunk).join("");
  const hunks: string[] = [];
  for (const line of lines.slice(firstHunk)) {
    if (line.startsWith("@@")) hunks.push(line);
    else hunks[hunks.length - 1] += line;
  }
  // Reserve room for the marker (hunks.length has the widest possible count).
  const budget = Math.max(0, maxChars - truncMarker(hunks.length).length);
  let out = header;
  let kept = 0;
  for (const h of hunks) {
    if (out.length + h.length > budget) break;
    out += h;
    kept++;
  }
  if (kept === 0) {
    const room = Math.max(0, budget - header.length);
    out = header + cutLines(hunks[0].split(/(?<=\n)/), room);
    return { diff: out + truncMarker(hunks.length - 1), truncated: true };
  }
  return { diff: out + truncMarker(hunks.length - kept), truncated: true };
}

function cutLines(lines: string[], max: number): string {
  let out = "";
  for (const l of lines) {
    if (out.length + l.length > max) break;
    out += l;
  }
  return out;
}

const MANIFEST_MAX_PATHS_PER_REASON = 25;

/**
 * Concise manifest of files triage left out of the inline diff, grouped by reason.
 * These files ARE part of the PR; they are only omitted from the diff for size or
 * because they are generated. Listing them (especially database migrations) stops
 * the reviewer from claiming, for example, that a migration is missing.
 * Returns [] when nothing was excluded.
 */
export function excludedFilesManifestLines(
  excluded: ReadonlyArray<{ path: string; reason: string }>,
): string[] {
  if (excluded.length === 0) return [];
  const byReason = new Map<string, string[]>();
  for (const e of excluded) byReason.set(e.reason, [...(byReason.get(e.reason) ?? []), e.path]);
  const lines = [
    "PR files omitted from the diff below (manifest):",
    "- These files ARE part of this pull request; they are only left out of the inline diff for size or because they are generated. Do NOT report them as missing (for example, do not claim a database migration is missing when a migration file is listed here). Read them in the worktree if you need their contents.",
  ];
  for (const [reason, paths] of byReason) {
    const shown = paths.slice(0, MANIFEST_MAX_PATHS_PER_REASON).join(", ");
    const more = paths.length > MANIFEST_MAX_PATHS_PER_REASON ? ", and " + (paths.length - MANIFEST_MAX_PATHS_PER_REASON) + " more" : "";
    lines.push("- " + reason + " (" + paths.length + "): " + shown + more);
  }
  return [...lines, ""];
}
