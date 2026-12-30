import { NO_FINDINGS_SUMMARY, type ReviewFinding, type ReviewMetadata, type ReviewReport, type ReviewRequest } from "@osos-reviewer/shared";
import { formatCoverage } from "./coverage.js";
import { buildMergePrompt } from "./prompts.js";
import type { ClusterOutcome, CoverageInfo } from "./types.js";

const SEVERITY_RANK: Record<string, number> = { critical: 5, high: 4, medium: 3, low: 2, info: 1 };
const norm = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase();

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

export function dedupeFindings(findings: ReviewFinding[]): ReviewFinding[] {
  const out: ReviewFinding[] = [];
  const index = new Map<string, number>();
  for (const f of findings) {
    const k = keyOf(f);
    const i = index.get(k);
    if (i === undefined) {
      index.set(k, out.length);
      out.push(f);
    } else if (better(f, out[i])) {
      out[i] = f;
    }
  }
  return out;
}

function withCoverage(summary: string, coverage: CoverageInfo): string {
  const cov = formatCoverage(coverage);
  return cov ? `${summary}\n\n${cov}` : summary;
}

export async function mergeReports(opts: {
  outcomes: ClusterOutcome[];
  coverage: CoverageInfo;
  runMerge: (prompt: string) => Promise<ReviewReport>;
  request: ReviewRequest;
  metadata: ReviewMetadata;
  log?: (msg: string) => void;
  /** Optional rendered Jira story context block added to the merge prompt. */
  jiraContext?: string;
  /** Frontend repo ids; the Angular checklist is included only when a frontend repo is involved. */
  frontendRepoIds?: string[];
  /** Primary worktree path, listed in the merge prompt. */
  primaryWorktree?: string;
}): Promise<ReviewReport> {
  const reviewed = opts.outcomes.filter((o) => o.status === "reviewed" && o.report);
  if (reviewed.length === 0) {
    throw new Error("No clusters were reviewed successfully");
  }
  const findings = dedupeFindings(reviewed.flatMap((o) => o.report!.findings));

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
      buildMergePrompt({ request: opts.request, metadata: opts.metadata, outcomes: opts.outcomes, coverage: opts.coverage, jiraContext: opts.jiraContext, frontendRepoIds: opts.frontendRepoIds, primaryWorktree: opts.primaryWorktree }),
    );
    summary = merged.summary;
    const seen = new Set(findings.map(keyOf));
    const added: ReviewFinding[] = [];
    for (const f of merged.findings) {
      const k = keyOf(f);
      if (!seen.has(k)) {
        seen.add(k);
        added.push(f);
      }
    }
    result = [...findings, ...added];
  } catch (err) {
    opts.log?.(`merge failed, using fallback summary: ${err instanceof Error ? err.message : String(err)}`);
    summary = `${reviewed.length} clusters reviewed, ${findings.length} findings.`;
  }
  return { summary: withCoverage(summary, opts.coverage), findings: result };
}
