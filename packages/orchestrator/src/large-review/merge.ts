import { NO_FINDINGS_SUMMARY, type ReviewFinding, type ReviewMetadata, type ReviewReport, type ReviewRequest } from "@osos-reviewer/shared";
import { formatCoverage } from "./coverage.js";
import { findingId } from "./finding-id.js";
import { buildMergePrompt } from "./prompts.js";
import type { ClusterOutcome, CoverageInfo } from "./types.js";

const SEVERITY_RANK: Record<string, number> = { critical: 5, high: 4, medium: 3, low: 2, info: 1 };
const norm = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase();
const normPath = (p: string | undefined): string => (p ?? "").trim().replace(/^\.\//, "").replace(/\\/g, "/");

/** Result of the merge Claude call: the merged report plus finding ids it grouped as one root cause. */
export type MergeCallResult = ReviewReport & { duplicateGroups?: string[][] };

function keyOf(f: ReviewFinding): string {
  const title = norm(f.title);
  return f.filePath
    ? `${f.filePath}\u0000${f.lineStart ?? ""}\u0000${f.category}\u0000${title}`
    : `\u0000${f.category}\u0000${title}`;
}

function better(a: ReviewFinding, b: ReviewFinding): boolean {
  const sa = SEVERITY_RANK[a.severity] ?? 0;
  const sb = SEVERITY_RANK[b.severity] ?? 0;
  if (sa !== sb) return sa > sb;
  return a.confidence === "confirmed" && b.confidence !== "confirmed";
}

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "do", "does", "for", "from", "has", "have", "in",
  "is", "it", "its", "not", "of", "on", "or", "so", "that", "the", "this", "to", "was", "when", "with",
]);

/** Lowercase word tokens with stop words removed and a light plural/verb-suffix stem. */
function titleTokens(title: string): Set<string> {
  const out = new Set<string>();
  for (const raw of title.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!raw || STOP_WORDS.has(raw)) continue;
    let w = raw;
    if (w.length > 4 && w.endsWith("ing")) w = w.slice(0, -3);
    else if (w.length > 3 && w.endsWith("ed")) w = w.slice(0, -2);
    else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
    out.add(w);
  }
  return out;
}

/** Jaccard similarity of two titles' word tokens (0..1). */
export function titleSimilarity(a: string, b: string): number {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

/** Line distance between two findings' ranges in the same file (0 when they overlap); Infinity without lines. */
function lineGap(a: ReviewFinding, b: ReviewFinding): number {
  if (a.lineStart == null || b.lineStart == null) return Infinity;
  const aEnd = a.lineEnd != null && a.lineEnd >= a.lineStart ? a.lineEnd : a.lineStart;
  const bEnd = b.lineEnd != null && b.lineEnd >= b.lineStart ? b.lineEnd : b.lineStart;
  if (a.lineStart <= bEnd && b.lineStart <= aEnd) return 0;
  return a.lineStart > bEnd ? a.lineStart - bEnd : b.lineStart - aEnd;
}

/** Near-line window and title-similarity thresholds for deterministic duplicate detection. */
const NEAR_LINES = 5;
const SAME_SPOT_SIMILARITY = 0.5;

/**
 * Conservative check that two findings describe the same issue, without a model:
 * - same file, overlapping or nearby lines, and similar titles, or
 * - same file and same normalized title when either has no line, or
 * - neither has a file, same category, and same normalized title.
 * The same generic title far apart in one file, or in two files, is kept as two findings;
 * cross-file root causes are grouped by the merge call (duplicateGroups) instead.
 */
export function isLikelyDuplicate(a: ReviewFinding, b: ReviewFinding): boolean {
  const ta = norm(a.title);
  const tb = norm(b.title);
  const pa = normPath(a.filePath);
  const pb = normPath(b.filePath);
  if (pa && pa === pb) {
    const gap = lineGap(a, b);
    if (gap <= NEAR_LINES && titleSimilarity(a.title, b.title) >= SAME_SPOT_SIMILARITY) return true;
    if (gap === Infinity && ta === tb) return true;
    return false;
  }
  return !pa && !pb && ta === tb && a.category === b.category;
}

function locationLabel(f: ReviewFinding): string | undefined {
  const path = normPath(f.filePath);
  if (!path) return undefined;
  const repo = f.repo ? `${f.repo}:` : "";
  return f.lineStart != null && f.lineStart > 0 ? `${repo}${path}:${f.lineStart}` : `${repo}${path}`;
}

/**
 * Collapse findings that share one root cause into one finding: the content of the most
 * severe (then confirmed) member, the best location (a file reviewed in this PR, with a
 * line), confirmed if any member was confirmed, and the other locations named in the evidence.
 */
export function combineDuplicates(members: ReviewFinding[], prFiles?: ReadonlySet<string>): ReviewFinding {
  if (members.length === 1) return members[0];
  let content = members[0];
  for (const m of members.slice(1)) if (better(m, content)) content = m;
  const locScore = (f: ReviewFinding): number =>
    (f.filePath && prFiles?.has(normPath(f.filePath)) ? 4 : 0) +
    (f.filePath ? 2 : 0) +
    (f.lineStart != null && f.lineStart > 0 ? 1 : 0);
  let location = content;
  for (const m of members) {
    const s = locScore(m);
    const best = locScore(location);
    if (s > best || (s === best && better(m, location))) location = m;
  }
  const merged: ReviewFinding = { ...content };
  if (location !== content) {
    for (const k of ["repo", "filePath", "lineStart", "lineEnd"] as const) delete merged[k];
    if (location.repo !== undefined) merged.repo = location.repo;
    if (location.filePath !== undefined) merged.filePath = location.filePath;
    if (location.lineStart !== undefined) merged.lineStart = location.lineStart;
    if (location.lineEnd !== undefined) merged.lineEnd = location.lineEnd;
  }
  if (members.some((m) => m.confidence === "confirmed")) merged.confidence = "confirmed";
  const own = locationLabel(merged);
  const others = [...new Set(members.map(locationLabel).filter((l): l is string => !!l && l !== own))];
  if (others.length > 0) merged.evidence = `${merged.evidence}\n\nAlso reported at: ${others.join(", ")}`;
  return merged;
}

export function dedupeFindings(findings: ReviewFinding[], prFiles?: ReadonlySet<string>): ReviewFinding[] {
  // Exact duplicates first (same file, line, category, and title).
  const exact: ReviewFinding[] = [];
  const index = new Map<string, number>();
  for (const f of findings) {
    const k = keyOf(f);
    const i = index.get(k);
    if (i === undefined) {
      index.set(k, exact.length);
      exact.push(f);
    } else if (better(f, exact[i])) {
      exact[i] = f;
    }
  }
  // Then near duplicates (same file, nearby lines, similar titles), grouped greedily.
  const groups: ReviewFinding[][] = [];
  for (const f of exact) {
    const g = groups.find((grp) => grp.some((m) => isLikelyDuplicate(m, f)));
    if (g) g.push(f);
    else groups.push([f]);
  }
  return groups.map((g) => combineDuplicates(g, prFiles));
}

/**
 * Apply the merge call's duplicate groups (finding ids). Invalid ids, ids already used by an
 * earlier group, and groups with fewer than two valid ids are ignored. Each group becomes one
 * finding at the position of its first member.
 */
export function applyDuplicateGroups(
  findings: ReviewFinding[],
  groups: unknown,
  prFiles?: ReadonlySet<string>,
): { findings: ReviewFinding[]; collapsed: number } {
  if (!Array.isArray(groups)) return { findings, collapsed: 0 };
  const ids = new Map(findings.map((f, i) => [findingId(i), i]));
  const used = new Set<number>();
  const groupOf = new Map<number, number[]>();
  for (const g of groups) {
    if (!Array.isArray(g)) continue;
    const members = [
      ...new Set(
        g.map((id) => (typeof id === "string" ? ids.get(id.trim().toUpperCase()) : undefined))
          .filter((i): i is number => i !== undefined && !used.has(i)),
      ),
    ].sort((a, b) => a - b);
    if (members.length < 2) continue;
    for (const i of members) used.add(i);
    groupOf.set(members[0], members);
  }
  const out: ReviewFinding[] = [];
  let collapsed = 0;
  findings.forEach((f, i) => {
    const members = groupOf.get(i);
    if (members) {
      out.push(combineDuplicates(members.map((m) => findings[m]), prFiles));
      collapsed += members.length - 1;
    } else if (!used.has(i)) {
      out.push(f);
    }
  });
  return { findings: out, collapsed };
}

function withCoverage(summary: string, coverage: CoverageInfo): string {
  const cov = formatCoverage(coverage);
  return cov ? `${summary}\n\n${cov}` : summary;
}

export async function mergeReports(opts: {
  outcomes: ClusterOutcome[];
  coverage: CoverageInfo;
  runMerge: (prompt: string) => Promise<MergeCallResult>;
  request: ReviewRequest;
  metadata: ReviewMetadata;
  log?: (msg: string) => void;
  /** Optional rendered Jira story context block added to the merge prompt. */
  jiraContext?: string;
  /** Frontend repo ids; the Angular checklist is included only when a frontend repo is involved. */
  frontendRepoIds?: string[];
  /** Backend repo ids; the backend checklist is included only when a backend repo is involved. */
  backendRepoIds?: string[];
  /** Primary worktree path, listed in the merge prompt. */
  primaryWorktree?: string;
}): Promise<ReviewReport> {
  const reviewed = opts.outcomes.filter((o) => o.status === "reviewed" && o.report);
  if (reviewed.length === 0) {
    throw new Error("No clusters were reviewed successfully");
  }
  // Files of this PR's diff: a duplicate group keeps a location in one of them when it can.
  const prFiles = new Set(opts.outcomes.flatMap((o) => o.cluster.files.map((f) => normPath(f.path))));
  const all = reviewed.flatMap((o) => o.report!.findings);
  const findings = dedupeFindings(all, prFiles);
  if (findings.length < all.length) {
    opts.log?.(`merge: collapsed ${all.length - findings.length} duplicate finding(s) before the merge call`);
  }

  if (reviewed.length === 1) {
    const r = reviewed[0].report!;
    return { summary: withCoverage(r.summary, opts.coverage), findings };
  }
  if (findings.length === 0) {
    return { summary: withCoverage(NO_FINDINGS_SUMMARY, opts.coverage), findings };
  }

  let summary: string;
  let result = findings;
  try {
    const merged = await opts.runMerge(
      buildMergePrompt({
        request: opts.request,
        metadata: opts.metadata,
        outcomes: opts.outcomes,
        coverage: opts.coverage,
        jiraContext: opts.jiraContext,
        frontendRepoIds: opts.frontendRepoIds,
        backendRepoIds: opts.backendRepoIds,
        primaryWorktree: opts.primaryWorktree,
        findings,
      }),
    );
    summary = merged.summary;
    const grouped = applyDuplicateGroups(findings, merged.duplicateGroups, prFiles);
    if (grouped.collapsed > 0) {
      opts.log?.(`merge: collapsed ${grouped.collapsed} duplicate finding(s) reported for the same root cause`);
    }
    const seen = [...grouped.findings];
    const added: ReviewFinding[] = [];
    for (const f of merged.findings) {
      if (!seen.some((s) => keyOf(s) === keyOf(f) || isLikelyDuplicate(s, f))) {
        seen.push(f);
        added.push(f);
      }
    }
    result = [...grouped.findings, ...added];
  } catch (err) {
    opts.log?.(`merge failed, using fallback summary: ${err instanceof Error ? err.message : String(err)}`);
    summary = `${reviewed.length} clusters reviewed, ${findings.length} findings.`;
  }
  return { summary: withCoverage(summary, opts.coverage), findings: result };
}
