import type { ReviewFinding } from "@osos-reviewer/shared";

/**
 * Post-filter for stacked PR reviews.
 *
 * The focused diff given to the model is scoped to the PR's own changes, but
 * GitHub's PR diff (base...head) still contains the parent PR's changes, so a
 * finding the model anchors on parent code in a shared file can still be posted
 * as an inline comment. These helpers map the scoped diff to the head-side line
 * ranges it touches and drop primary-repo findings that point outside them.
 */

export type ScopedRanges = Map<string, Array<[number, number]>>;

const HUNK_RE = /^@@+ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

function unquotePath(value: string): string {
  const v = value.trim();
  if (v.startsWith('"') && v.endsWith('"')) {
    return v
      .slice(1, -1)
      .replace(/\\([0-7]{1,3}|.)/g, (_m, c: string) =>
        /^[0-7]+$/.test(c) ? String.fromCharCode(parseInt(c, 8)) : c === "t" ? "\t" : c === "n" ? "\n" : c,
      );
  }
  return v;
}

function stripPrefix(value: string): string {
  const v = unquotePath(value);
  return v.startsWith("a/") || v.startsWith("b/") ? v.slice(2) : v;
}

/**
 * Parses a unified diff (as produced by focusedDiff) into head-side line
 * ranges per file. Context lines of a hunk count as in range. A pure deletion
 * hunk maps to the line before/after the deletion on the head side.
 */
export function parseScopedRanges(diff: string): ScopedRanges {
  const ranges: ScopedRanges = new Map();
  let oldPath: string | null = null;
  let current: string | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      current = null;
      oldPath = null;
      continue;
    }
    if (current === null && line.startsWith("--- ")) {
      const p = line.slice(4);
      oldPath = p === "/dev/null" ? null : stripPrefix(p);
      continue;
    }
    if (current === null && line.startsWith("+++ ")) {
      const p = line.slice(4);
      current = p === "/dev/null" ? oldPath : stripPrefix(p);
      if (current && !ranges.has(current)) ranges.set(current, []);
      continue;
    }
    if (line.startsWith("rename to ")) {
      current = unquotePath(line.slice("rename to ".length));
      if (!ranges.has(current)) ranges.set(current, []);
      continue;
    }
    const m = HUNK_RE.exec(line);
    if (m && current) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      const from = count === 0 ? Math.max(1, start) : start;
      const to = count === 0 ? Math.max(1, start + 1) : start + count - 1;
      ranges.get(current)!.push([from, to]);
    }
  }
  return ranges;
}

function normalizePath(filePath: string): string {
  return filePath.replace(/^\.\//, "").replace(/^\//, "");
}

export type ScopeFilterResult = {
  kept: ReviewFinding[];
  dropped: ReviewFinding[];
};

/**
 * Drops findings on the primary repo whose file is not in the scoped diff, or
 * whose line range does not overlap any scoped hunk of that file. Findings
 * without a file path, and findings on another repo (companion), are kept.
 */
export function filterFindingsToScope(
  findings: ReviewFinding[],
  ranges: ScopedRanges,
  isPrimaryRepo: (repo: string | undefined) => boolean,
): ScopeFilterResult {
  const kept: ReviewFinding[] = [];
  const dropped: ReviewFinding[] = [];
  for (const f of findings) {
    if (!f.filePath || !isPrimaryRepo(f.repo)) {
      kept.push(f);
      continue;
    }
    const fileRanges = ranges.get(normalizePath(f.filePath));
    if (!fileRanges) {
      dropped.push(f);
      continue;
    }
    if (f.lineStart == null || f.lineStart <= 0 || fileRanges.length === 0) {
      kept.push(f);
      continue;
    }
    const start = f.lineStart;
    const end = f.lineEnd != null && f.lineEnd >= start ? f.lineEnd : start;
    if (fileRanges.some(([a, b]) => start <= b && end >= a)) {
      kept.push(f);
    } else {
      dropped.push(f);
    }
  }
  return { kept, dropped };
}
