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

function pathFromGitHeader(line: string): string {
  const rest = line.slice("diff --git a/".length);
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
        path = line.slice("rename to ".length);
      } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        status = "binary";
      } else if (line.startsWith("+++ b/")) path = line.slice("+++ b/".length);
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

export function truncateAtHunks(
  fileDiff: string,
  maxChars: number,
): { diff: string; truncated: boolean } {
  if (fileDiff.length <= maxChars) return { diff: fileDiff, truncated: false };
  const lines = fileDiff.split(/(?<=\n)/);
  const firstHunk = lines.findIndex((l) => l.startsWith("@@"));
  if (firstHunk === -1) return { diff: cutLines(lines, maxChars), truncated: true };
  const header = lines.slice(0, firstHunk).join("");
  const hunks: string[] = [];
  for (const line of lines.slice(firstHunk)) {
    if (line.startsWith("@@")) hunks.push(line);
    else hunks[hunks.length - 1] += line;
  }
  let out = header;
  let kept = 0;
  for (const h of hunks) {
    if (out.length + h.length > maxChars) break;
    out += h;
    kept++;
  }
  if (kept === 0) {
    const room = Math.max(0, maxChars - header.length);
    out = header + cutLines(hunks[0].split(/(?<=\n)/), room);
  }
  return { diff: out, truncated: true };
}

function cutLines(lines: string[], max: number): string {
  let out = "";
  for (const l of lines) {
    if (out.length + l.length > max) break;
    out += l;
  }
  return out;
}
