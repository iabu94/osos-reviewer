import { loadPrFileGraph, type PrFileGraph } from "@osos-reviewer/code-intel";
import type { EmbeddingProvider } from "@osos-reviewer/knowledge";
import {
  NO_FINDINGS_SUMMARY,
  type AppConfig,
  type CodingStandardRule,
  type LargeReviewConfig,
  type ReviewDiagnostics,
  type ReviewMetadata,
  type ReviewReport,
  type ReviewRequest,
} from "@osos-reviewer/shared";
import type { Pool } from "pg";
import { runClaudeReview } from "../claude.js";
import { parseClaudeReviewOutput } from "../parse-claude.js";
import { MERGE_OUTPUT_JSON_SCHEMA, parseDuplicateGroups, parseReviewReport } from "../review-schema.js";
import { buildClusters } from "./cluster.js";
import { buildContextPack, renderContextPack, type ContextPackDeps } from "./context-pack.js";
import { computeCoverage, formatCoverage } from "./coverage.js";
import { mergeReports, type MergeCallResult } from "./merge.js";
import { buildClusterPrompt } from "./prompts.js";
import { reviewClusters, splitClusterInHalves } from "./run-clusters.js";
import { ClusterTimeoutError, type Cluster, type CoverageInfo, type TriageResult } from "./types.js";

export { excludedFilesManifestLines, triageDiff } from "./triage.js";
export type { CoverageInfo, TriageResult } from "./types.js";

export type LargeReviewResult =
  | { status: "completed"; report: ReviewReport; coverage: CoverageInfo; diagnostics: ReviewDiagnostics }
  | {
      status: "failed";
      error: { code: string; message: string };
      coverage?: CoverageInfo;
      diagnostics: ReviewDiagnostics;
    };

type ClaudeOpts = Omit<Parameters<typeof runClaudeReview>[0], "prompt">;

export function shouldUseLargeReview(triage: TriageResult, cfg: LargeReviewConfig): boolean {
  const chars = triage.reviewable.reduce((n, f) => n + f.chars, 0);
  return chars > cfg.singlePassMaxChars || triage.reviewable.length > cfg.singlePassMaxFiles;
}

/** Report for a PR whose changes are all noise: no Claude call, coverage lists the exclusions. */
export function noReviewableReport(triage: TriageResult): ReviewReport {
  const cov = formatCoverage({
    totalClusters: 0,
    reviewedClusters: 0,
    unreviewedFiles: [],
    excluded: triage.excluded,
    truncatedFiles: [],
  });
  return { summary: cov ? `${NO_FINDINGS_SUMMARY}\n\n${cov}` : NO_FINDINGS_SUMMARY, findings: [] };
}

const DIAG_KEYS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "totalCostUsd"] as const;

function addDiagnostics(total: ReviewDiagnostics, d: ReviewDiagnostics | undefined): void {
  if (!d) return;
  for (const k of DIAG_KEYS) {
    if (d[k] !== undefined) total[k] = (total[k] ?? 0) + d[k]!;
  }
}

const EMPTY_GRAPH: PrFileGraph = { symbols: [], edges: [], routeLinks: [] };

export async function reviewLarge(input: {
  request: ReviewRequest;
  metadata: ReviewMetadata;
  config: AppConfig;
  triage: TriageResult;
  pool: Pool;
  embedder: EmbeddingProvider;
  primaryWorktree: string;
  claude: ClaudeOpts;
  runClaude?: typeof runClaudeReview;
  contextDeps?: Partial<ContextPackDeps>;
  log?: (msg: string) => void;
  /** Optional rendered Jira story context block added to cluster prompts. */
  jiraContext?: string;
}): Promise<LargeReviewResult> {
  const log = input.log ?? (() => {});
  const runClaude = input.runClaude ?? runClaudeReview;
  const cfg = input.config.largeReview;
  const { triage, request, metadata } = input;
  const diagnostics: ReviewDiagnostics = {};
  const logTokens = () =>
    log(
      `large-review: tokens in=${diagnostics.inputTokens ?? 0} out=${diagnostics.outputTokens ?? 0} ` +
        `cost=${(diagnostics.totalCostUsd ?? 0).toFixed(4)} cacheRead=${diagnostics.cacheReadTokens ?? 0} ` +
        `cacheCreate=${diagnostics.cacheCreationTokens ?? 0}`,
    );

  log(`large-review: triage reviewable=${triage.reviewable.length} excluded=${triage.excluded.length}`);
  if (triage.reviewable.length === 0) {
    return {
      status: "completed",
      report: noReviewableReport(triage),
      coverage: computeCoverage({ outcomes: [], excluded: triage.excluded }),
      diagnostics,
    };
  }

  const backendRepoIds = input.config.repos.filter((r) => r.role === "backend").map((r) => r.id);
  const frontendRepoIds = input.config.repos.filter((r) => r.role === "frontend").map((r) => r.id);

  let graph = EMPTY_GRAPH;
  try {
    graph = await loadPrFileGraph({
      pool: input.pool,
      reviewId: request.reviewId,
      repoIds: [metadata.primaryRepoId, ...metadata.companions.map((c) => c.repoId)],
    });
  } catch (err) {
    log(`large-review: PR graph unavailable, clustering by directory: ${err instanceof Error ? err.message : String(err)}`);
  }

  const clusters = buildClusters({
    files: triage.reviewable,
    graph,
    primaryRepoId: metadata.primaryRepoId,
    maxChars: cfg.clusterMaxChars,
  });
  const clusterNames = clusters.map((c) => c.name);
  log(`large-review: ${clusters.length} clusters`);

  // Safety cap: a runaway cluster count (typically a huge branch-sync/promotion PR
  // that slipped past the webhook filter) would spawn dozens of Claude sessions
  // and can exhaust the Claude session limit. Fail before any Claude call.
  const maxClusters = cfg.maxClusters;
  if (maxClusters > 0 && clusters.length > maxClusters) {
    const message =
      `Clustered review skipped: the PR was split into ${clusters.length} clusters, above the LARGE_REVIEW_MAX_CLUSTERS limit of ${maxClusters}. No Claude calls were made. This often means a branch-sync/promotion PR; review it manually or raise LARGE_REVIEW_MAX_CLUSTERS.`;
    log(`large-review: ${message}`);
    return {
      status: "failed",
      error: { code: "large_review_cluster_limit", message },
      coverage: {
        totalClusters: clusters.length,
        reviewedClusters: 0,
        unreviewedFiles: clusters.flatMap((c) => c.files.map((f) => f.path)),
        excluded: triage.excluded,
        truncatedFiles: [],
      },
      diagnostics,
    };
  }

  const contextDeps: ContextPackDeps = {
    pool: input.pool,
    embedder: input.embedder,
    reviewId: request.reviewId,
    backendRepoIds,
    frontendRepoIds,
    standardsCache: new Map<string, CodingStandardRule[]>(),
    ...input.contextDeps,
  };

  // Packs are built one at a time (the shared standards cache holds resolved
  // values, so concurrent builds would duplicate retrievals) and reused on retry.
  const packs = new Map<string, Promise<string>>();
  let packChain: Promise<unknown> = Promise.resolve();
  const packFor = (c: Cluster): Promise<string> => {
    let p = packs.get(c.id);
    if (!p) {
      p = packChain.then(async () => renderContextPack(await buildContextPack(c, graph.symbols, contextDeps)));
      packChain = p.catch(() => undefined);
      packs.set(c.id, p);
    }
    return p;
  };

  /** One Claude call; throws ClusterTimeoutError on timeout, Error on non-zero exit or invalid output. */
  const callClaude = async (
    prompt: string,
    opts: { keepSummary?: boolean; merge?: boolean } = {},
  ): Promise<MergeCallResult> => {
    const res = await runClaude({
      ...input.claude,
      prompt,
      ...(opts.merge ? { jsonSchema: MERGE_OUTPUT_JSON_SCHEMA } : {}),
    });
    const parsed = res.stdout ? parseClaudeReviewOutput(res.stdout) : undefined;
    addDiagnostics(diagnostics, parsed?.diagnostics);
    if (res.timedOut) throw new ClusterTimeoutError(res.stderr || "Claude call timed out");
    if (res.exitCode !== 0) throw new Error(res.stderr || `Claude exited ${res.exitCode}`);
    if (!parsed || !parsed.ok) throw new Error(parsed?.message ?? "Claude produced no output");
    const raw = (parsed.raw as { structured_output?: unknown } | undefined)?.structured_output;
    const extra = opts.merge ? { duplicateGroups: parseDuplicateGroups(raw) } : {};
    if (opts.keepSummary && parsed.report.findings.length === 0) {
      // parseClaudeReviewOutput swaps in NO_FINDINGS_SUMMARY for empty findings; the merge
      // call returns only NEW findings (usually none), so keep its own summary.
      return { ...parsed.report, summary: parseReviewReport(raw).summary, ...extra };
    }
    return { ...parsed.report, ...extra };
  };

  const timedOut = new Set<string>();
  // Parts of a timed-out cluster that is retried in smaller pieces, by part id.
  const splitParent = new Map<string, { parent: Cluster; parts: Cluster[] }>();
  const splitCluster = (c: Cluster): Cluster[] | null => {
    const parts = splitClusterInHalves(c);
    for (const p of parts ?? []) splitParent.set(p.id, { parent: c, parts: parts! });
    return parts;
  };
  let done = 0;
  const reviewOne = async (c: Cluster): Promise<ReviewReport> => {
    const idx = clusters.indexOf(c) + 1;
    const label = idx > 0 ? `${idx}/${clusters.length}` : "retry";
    const split = splitParent.get(c.id);
    const names = split
      ? clusterNames.flatMap((n) => (n === split.parent.name ? split.parts.map((p) => p.name) : [n]))
      : clusterNames;
    const chars = c.files.reduce((n, f) => n + f.chars, 0);
    log(`large-review: cluster ${label} running (${c.name}, ${c.files.length} files, ${chars} chars)`);
    const started = Date.now();
    const prompt = buildClusterPrompt({
      request,
      metadata,
      cluster: c,
      contextPack: await packFor(c),
      clusterNames: names,
      totalFiles: triage.reviewable.length,
      primaryWorktree: input.primaryWorktree,
      backendRepoIds,
      frontendRepoIds,
      jiraContext: input.jiraContext,
      excludedFiles: triage.excluded,
    });
    try {
      const report = await callClaude(prompt);
      timedOut.delete(c.id);
      done++;
      log(`large-review: cluster ${done}/${clusters.length} done (${c.name}, ${Date.now() - started}ms, ${chars} chars)`);
      return report;
    } catch (err) {
      if (err instanceof ClusterTimeoutError) {
        timedOut.add(c.id);
        log(
          `large-review: cluster ${label} timed out (${c.name}, ${Date.now() - started}ms, ${c.files.length} files, ${chars} chars; per-call limit REVIEW_TIMEOUT_MS=${input.claude.timeoutMs})`,
        );
      } else timedOut.delete(c.id);
      throw err;
    }
  };

  const outcomes = await reviewClusters({
    clusters,
    reviewOne,
    concurrency: cfg.clusterConcurrency,
    deadlineAt: Date.now() + cfg.totalTimeoutMs,
    log: (m) => log(`large-review: ${m}`),
    splitCluster,
    // Start a timeout retry only when a full per-call timeout still fits before the deadline.
    timeoutRetryMinMs: input.claude.timeoutMs,
  });
  const coverage = computeCoverage({ outcomes, excluded: triage.excluded });

  if (coverage.reviewedClusters === 0) {
    const failed = outcomes.filter((o) => o.status === "failed");
    const allTimedOut = failed.every((o) => timedOut.has(o.cluster.id));
    const code = allTimedOut ? "claude_timeout" : "claude_failed";
    const firstError = failed.find((o) => o.error)?.error;
    logTokens();
    return {
      status: "failed",
      error: {
        code,
        message: `No cluster of ${clusters.length} was reviewed successfully${firstError ? `: ${firstError}` : ""}`,
      },
      coverage,
      diagnostics,
    };
  }

  const report = await mergeReports({
    outcomes,
    coverage,
    request,
    metadata,
    jiraContext: input.jiraContext,
    frontendRepoIds,
    backendRepoIds,
    primaryWorktree: input.primaryWorktree,
    runMerge: (prompt) => {
      log("large-review: merge");
      return callClaude(prompt, { keepSummary: true, merge: true });
    },
    log: (m) => log(`large-review: ${m}`),
  });
  logTokens();
  return { status: "completed", report, coverage, diagnostics };
}
