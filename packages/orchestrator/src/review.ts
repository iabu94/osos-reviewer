import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  UnknownRepositoryError,
  type AppConfig,
  type CompanionRef,
  type RepoConfig,
  type ReviewMetadata,
  type ReviewReport,
  type ReviewRequest,
  type ReviewResult,
  type StackedParentRef,
} from "@osos-reviewer/shared";
import {
  createWorktree,
  fetchOrigin,
  findStackParent,
  resolveStackedDiffBase,
  type OpenPull,
  resolvePrTicketIds,
  type CompanionPull,
  focusedDiff,
  removeWorktree,
  selectCompanions,
} from "@osos-reviewer/git-manager";
import { createPool, healthCheck, migrate } from "@osos-reviewer/db";
import { cleanupPrIndex, indexPrDelta } from "@osos-reviewer/code-intel";
import { createEmbeddingProvider } from "@osos-reviewer/knowledge";
import { runClaudeReview } from "./claude.js";
import type { ReviewLogger } from "./log.js";
import { parseClaudeReviewOutput } from "./parse-claude.js";
import { buildReviewPrompt } from "./prompt.js";
import { filterFindingsToScope, parseScopedRanges } from "./stacked-scope.js";
import { loadJiraContextForPr } from "./jira-context.js";
import {
  appendToolboxSection,
  cleanupToolboxContext,
  prepareToolboxContext,
  toolboxAddDirs,
  type ToolboxContext,
  type ToolboxPull,
} from "./toolbox-context.js";
import { formatCoverage } from "./large-review/coverage.js";
import { brainDocsSkipSummary, isBrainDocsOnlyPr } from "./brain-docs.js";
import {
  noReviewableReport,
  reviewLarge,
  shouldUseLargeReview,
  triageDiff,
} from "./large-review/index.js";

export const REVIEW_ID_RE = /^[A-Za-z0-9_-]+$/;

export type PrBranches = {
  primaryBranch: string;
  targetBranch: string;
  headRef: string;
  /** PR title, used first for ticket extraction when present. */
  title?: string;
  /** PR description, used to find referenced Jira tickets when present. */
  body?: string;
  /** PR author login, used as a signal for heuristic companion PR matching. */
  author?: string;
};

export type ReviewDeps = {
  config: AppConfig;
  requireDb?: boolean;
  claudeCliPath: string;
  mcpServerCommand: string;
  mcpServerArgs: string[];
  getPrBranches: (prUrl: string) => Promise<PrBranches>;
  /**
   * Current base branch of the PR (a light GitHub lookup), used to detect a base change
   * during the review. Falls back to getPrBranches when omitted.
   */
  getPrBaseBranch?: (prUrl: string) => Promise<string>;
  listRemoteBranches: (repoPath: string) => Promise<string[]>;
  /**
   * Recent PRs of a companion repo (`owner/repo`), for companion PR matching.
   * When omitted or failing, companion resolution uses git branches only.
   */
  listCompanionPulls?: (githubRepo: string) => Promise<CompanionPull[]>;
  /**
   * Open PRs of the primary repo (owner/repo) targeting baseBranch, for
   * stacked-PR detection. When omitted or failing, the review uses the normal
   * base..head diff.
   */
  listOpenPulls?: (githubRepo: string, baseBranch: string) => Promise<OpenPull[]>;
  runClaude?: typeof runClaudeReview;
  dbHealth?: (databaseUrl: string) => Promise<{ ok: true; vector: boolean }>;
  indexPrDelta?: typeof indexPrDelta;
  cleanupPrIndex?: typeof cleanupPrIndex;
  dbPoolFactory?: (url: string) => ReturnType<typeof createPool>;
  logger?: ReviewLogger;
  /** fetch implementation for optional Jira story context lookups (tests). */
  jiraFetch?: typeof fetch;
  /** Lists open PRs of the toolbox repo, for toolbox reference context (tests). */
  listToolboxPulls?: (githubRepo: string) => Promise<ToolboxPull[]>;
};

export function parsePrUrl(prUrl: string): {
  host: string;
  owner: string;
  repo: string;
  number: number;
} {
  const match = prUrl.match(
    /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/i,
  );
  if (!match) {
    throw new Error(`Unsupported PR URL: ${prUrl}`);
  }
  return {
    host: match[1]!,
    owner: match[2]!,
    repo: match[3]!,
    number: Number(match[4]),
  };
}

export function findPrimaryRepo(config: AppConfig, owner: string, repo: string) {
  const githubRepo = `${owner}/${repo}`;
  const found = config.repos.find(
    (r) => r.githubRepo === githubRepo || r.id === repo,
  );
  if (!found) {
    throw new UnknownRepositoryError(`No configured repo for ${githubRepo}`);
  }
  return found;
}

/** Every repo of the opposite role, in config order (the first is the fallback). */
function findCompanionRepos(config: AppConfig, primaryId: string): RepoConfig[] {
  const primary = config.repos.find((r) => r.id === primaryId)!;
  const candidates = config.repos.filter(
    (r) => r.id !== primaryId && r.role !== primary.role,
  );
  if (candidates.length === 0) {
    throw new UnknownRepositoryError("No companion repository configured");
  }
  return candidates;
}

/** The companion repos and branches to check out next to a PR. */
export async function selectPrCompanions(opts: {
  deps: ReviewDeps;
  primary: RepoConfig;
  prNumber: number;
  branches: PrBranches;
  ticketIds: string[];
}): Promise<ReturnType<typeof selectCompanions<RepoConfig>>> {
  const { deps, primary, prNumber, branches, ticketIds } = opts;
  deps.logger?.info("review stage: resolve companion branch", undefined, { base: false });
  const candidates: Array<{
    repo: RepoConfig;
    branches: string[];
    pulls?: CompanionPull[];
    defaultBaseBranch: string;
    excludePullNumber?: number;
  }> = [];
  for (const repo of findCompanionRepos(deps.config, primary.id)) {
    // Fetch first so a ticket branch pushed since the last review is seen.
    await fetchOrigin(repo.localPath);
    let pulls: CompanionPull[] | undefined;
    if (ticketIds.length > 0 && repo.githubRepo && deps.listCompanionPulls) {
      try {
        pulls = await deps.listCompanionPulls(repo.githubRepo);
      } catch (err) {
        deps.logger?.warn(
          "companion PR lookup failed; falling back to git branch resolution",
          {
            repoId: repo.id,
            err: err instanceof Error ? err.message : String(err),
          },
        );
      }
    }
    candidates.push({
      repo,
      branches: await deps.listRemoteBranches(repo.localPath),
      pulls,
      defaultBaseBranch: repo.defaultBaseBranch,
      excludePullNumber:
        repo.id === primary.id || repo.githubRepo === primary.githubRepo
          ? prNumber
          : undefined,
    });
  }
  return selectCompanions({
    candidates,
    ticketIds,
    ticketPattern: deps.config.ticketPattern,
    primaryHeadRef: branches.headRef,
    primaryTitle: branches.title,
    primaryAuthor: branches.author,
    primaryBaseRef: branches.targetBranch,
    fallbackBranch: deps.config.companionFallbackBranch,
  });
}

async function defaultDbHealth(databaseUrl: string) {
  const pool = createPool(databaseUrl);
  try {
    await migrate(pool);
    return await healthCheck(pool);
  } finally {
    await pool.end();
  }
}

function repoIdsByRole(config: AppConfig, role: "backend" | "frontend"): string[] {
  return config.repos.filter((r) => r.role === role).map((r) => r.id);
}

/** Human/Claude readable note describing stacked-PR scoping. */
export function stackedScopeNote(parent: StackedParentRef): string {
  const sha = parent.parentHeadSha.slice(0, 12);
  return (
    "Stacked PR: this PR is stacked on open PR #" + parent.parentPrNumber +
    " (" + parent.parentBranch + " @ " + sha + "). " +
    "The focused diff is scoped to this PR's own commits on top of #" + parent.parentPrNumber +
    " (" + sha + "..HEAD) instead of the full diff against " +
    parent.originalBaseBranch + ". Changes from #" + parent.parentPrNumber + " and earlier stacked PRs " +
    "are reviewed in those PRs and are intentionally out of scope here."
  );
}

/**
 * Drops findings that point at primary-repo code outside the stacked PR's own
 * scoped diff (e.g. parent-PR code in a file the stacked PR only touched
 * lightly). Fail-open: returns the report unchanged if anything goes wrong.
 */
function scopeReportToStackedDiff(
  report: ReviewReport,
  scopedDiff: string,
  primary: RepoConfig,
  log?: ReviewLogger,
): ReviewReport {
  try {
    const names = new Set(
      [primary.id, primary.githubRepo, primary.githubRepo?.split("/")[1]].filter(
        (v): v is string => typeof v === "string" && v.length > 0,
      ),
    );
    const { kept, dropped } = filterFindingsToScope(
      report.findings,
      parseScopedRanges(scopedDiff),
      (repo) => !repo || names.has(repo),
    );
    if (dropped.length === 0) {
      return report;
    }
    log?.info("stacked PR: dropped findings outside the scoped diff", {
      dropped: dropped.length,
      locations: dropped.map((f) => (f.filePath ?? "?") + ":" + (f.lineStart ?? "-")).join(", "),
    });
    const note =
      "Stacked PR scoping removed " + dropped.length +
      " finding(s) located outside this PR's own changes (parent PR code).";
    return { ...report, summary: report.summary + "\n\n" + note, findings: kept };
  } catch {
    return report;
  }
}

function withStackedNote(
  report: ReviewReport,
  parent: StackedParentRef | undefined,
): ReviewReport {
  if (!parent) {
    return report;
  }
  return { ...report, summary: stackedScopeNote(parent) + "\n\n" + report.summary };
}

function tryDiagnosticsFromStdout(stdout: string) {
  const parsed = parseClaudeReviewOutput(stdout);
  return parsed.diagnostics;
}

/** The PR base branch changed while a review attempt was running. */
type BaseBranchChanged = { kind: "base_branch_changed"; from: string; to: string };

function isBaseBranchChanged(
  value: ReviewResult | BaseBranchChanged,
): value is BaseBranchChanged {
  return (value as BaseBranchChanged).kind === "base_branch_changed";
}

/**
 * Current base branch of the PR, re-read from GitHub. Fail open: undefined when the
 * lookup fails, so a transient error never fails or restarts a review.
 */
async function currentPrBaseBranch(
  prUrl: string,
  deps: ReviewDeps,
): Promise<string | undefined> {
  try {
    const base = deps.getPrBaseBranch
      ? await deps.getPrBaseBranch(prUrl)
      : (await deps.getPrBranches(prUrl)).targetBranch;
    return typeof base === "string" && base.length > 0 ? base : undefined;
  } catch (err) {
    deps.logger?.warn("PR base branch re-check failed; continuing with the resolved base", {
      err: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * Review a PR. The PR base branch is re-read from GitHub shortly before the diff is
 * computed and again once the review finished (before a cluster-limit failure or any
 * result is handed back for posting). If the author changed the base meanwhile, the
 * review is restarted once against the new base.
 */
export async function runReview(
  request: ReviewRequest,
  deps: ReviewDeps,
): Promise<ReviewResult> {
  const first = await runReviewAttempt(request, deps, { allowBaseRestart: true });
  let change: BaseBranchChanged | undefined;
  if (isBaseBranchChanged(first)) {
    change = first;
  } else {
    const resolvedBase = first.metadata?.targetBranch;
    if (!resolvedBase) {
      return first;
    }
    const current = await currentPrBaseBranch(request.prUrl, deps);
    if (!current || current === resolvedBase) {
      return first;
    }
    change = { kind: "base_branch_changed", from: resolvedBase, to: current };
  }
  deps.logger?.warn("PR base branch changed during the review; restarting once against the new base", {
    from: change.from,
    to: change.to,
  });
  const second = await runReviewAttempt(request, deps, { allowBaseRestart: false });
  if (isBaseBranchChanged(second)) {
    // Not reachable: restarts are disabled for the second attempt.
    return {
      reviewId: request.reviewId,
      status: "failed",
      error: { code: "base_branch_changed", message: `PR base branch changed from ${second.from} to ${second.to}` },
    };
  }
  if (second.metadata) {
    second.metadata.baseBranchChangedFrom = change.from;
  }
  return second;
}

async function runReviewAttempt(
  request: ReviewRequest,
  deps: ReviewDeps,
  attempt: { allowBaseRestart: boolean },
): Promise<ReviewResult | BaseBranchChanged> {
  const worktrees: string[] = [];
  const created: Array<{ repoPath: string; worktreePath: string }> = [];
  const toolboxCreated: Array<{ repoPath: string; worktreePath: string }> = [];
  let claimedReviewDir: string | null = null;
  let pool: ReturnType<typeof createPool> | null = null;
  const log = (msg: string): void => {
    // Stage progress: message only (no component / reviewId / repoId extras).
    deps.logger?.info(msg, undefined, { base: false });
  };

  const cleanup = async () => {
    log("review stage: cleanup");
    if (pool) {
      const usedPool = pool;
      pool = null;
      try {
        await (deps.cleanupPrIndex ?? cleanupPrIndex)(
          usedPool,
          request.reviewId,
        );
      } catch {
        // best-effort
      }
      try {
        await usedPool.end();
      } catch {
        // best-effort
      }
    }
    for (const wt of created) {
      try {
        await removeWorktree(wt);
      } catch {
        // best-effort
      }
    }
    await cleanupToolboxContext(toolboxCreated);
    if (claimedReviewDir) {
      try {
        await rm(claimedReviewDir, { recursive: true, force: true });
      } catch {
        // best-effort
      }
    }
  };

  try {
    if (!REVIEW_ID_RE.test(request.reviewId)) {
      return {
        reviewId: request.reviewId,
        status: "failed",
        error: {
          code: "invalid_review_id",
          message: "reviewId must match ^[A-Za-z0-9_-]+$",
        },
      };
    }

    log("review stage: claim worktree");
    try {
      await mkdir(deps.config.worktreeRoot, { recursive: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        reviewId: request.reviewId,
        status: "failed",
        error: {
          code: "worktree_root_unavailable",
          message: `Could not create WORKTREE_ROOT (${deps.config.worktreeRoot}): ${message}`,
        },
      };
    }

    const reviewDir = join(deps.config.worktreeRoot, request.reviewId);
    try {
      await mkdir(reviewDir, { recursive: false });
      claimedReviewDir = reviewDir;
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err
          ? String((err as { code: unknown }).code)
          : undefined;
      if (code === "EEXIST") {
        return {
          reviewId: request.reviewId,
          status: "failed",
          error: {
            code: "review_id_in_use",
            message: `Review directory already exists: ${reviewDir}`,
          },
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return {
        reviewId: request.reviewId,
        status: "failed",
        error: {
          code: "worktree_claim_failed",
          message: `Could not claim review directory ${reviewDir}: ${message}`,
        },
      };
    }

    if (deps.requireDb) {
      log("review stage: database health check");
      const check = deps.dbHealth ?? defaultDbHealth;
      const health = await check(deps.config.databaseUrl);
      if (!health.ok || !health.vector) {
        return {
          reviewId: request.reviewId,
          status: "failed",
          error: {
            code: "db_unhealthy",
            message: "Database health check failed",
          },
        };
      }
    }

    log("review stage: resolve PR branches");
    const parsed = parsePrUrl(request.prUrl);
    const primary = findPrimaryRepo(deps.config, parsed.owner, parsed.repo);
    // Fail before the GitHub lookup when no companion repo is configured.
    findCompanionRepos(deps.config, primary.id);
    const branches = await deps.getPrBranches(request.prUrl);

    // Title first, then head branch. No ticket is not fatal: companions then
    // fall back to the same base branch or the configured default branch.
    const ticketIds = resolvePrTicketIds({
      title: branches.title,
      headRef: branches.headRef,
      pattern: deps.config.ticketPattern,
    });
    const ticketId: string | null = ticketIds[0] ?? null;
    if (!ticketId) {
      deps.logger?.warn(
        "no ticket id found in PR title or head branch; using companion fallback branches",
        { headRef: branches.headRef },
      );
    }

    const selected = await selectPrCompanions({
      deps,
      primary,
      prNumber: parsed.number,
      branches,
      ticketIds,
    });

    log("review stage: create primary worktree");
    const primaryWt = await createWorktree({
      repoPath: primary.localPath,
      worktreeRoot: deps.config.worktreeRoot,
      reviewId: request.reviewId,
      repoId: primary.id,
      branch: branches.primaryBranch,
    });
    created.push({
      repoPath: primary.localPath,
      worktreePath: primaryWt.worktreePath,
    });
    worktrees.push(primaryWt.worktreePath);

    const companions: Array<CompanionRef & { repo: RepoConfig }> = [];
    for (const { repo, branch, usedFallback, reason } of selected) {
      log("review stage: create companion worktree");
      const wt = await createWorktree({
        repoPath: repo.localPath,
        worktreeRoot: deps.config.worktreeRoot,
        reviewId: request.reviewId,
        repoId: repo.id,
        branch,
        fetch: false,
      });
      created.push({ repoPath: repo.localPath, worktreePath: wt.worktreePath });
      worktrees.push(wt.worktreePath);
      companions.push({ repo, repoId: repo.id, branch, usedFallback, reason, ...wt });
    }

    let stackedParent: StackedParentRef | undefined;
    if (
      deps.config.stackedPrScoping !== false &&
      deps.listOpenPulls &&
      primary.githubRepo
    ) {
      log("review stage: detect stacked parent PR");
      try {
        const pulls = await deps.listOpenPulls(
          primary.githubRepo,
          branches.targetBranch,
        );
        const parent = await findStackParent({
          worktreePath: primaryWt.worktreePath,
          baseBranch: branches.targetBranch,
          headSha: primaryWt.headSha,
          currentPrNumber: parsed.number,
          pulls,
          onCandidateError: (pull, message) =>
            deps.logger?.warn("stacked parent candidate skipped", {
              prNumber: pull.number,
              err: message,
            }),
        });
        if (parent) {
          stackedParent = {
            parentPrNumber: parent.parentPrNumber,
            parentBranch: parent.parentBranch,
            parentHeadSha: parent.parentHeadSha,
            originalBaseBranch: parent.originalBaseBranch,
          };
          deps.logger?.info("stacked PR detected; scoping diff to parent PR head", {
            prNumber: parsed.number,
            parentPrNumber: parent.parentPrNumber,
            commitsAhead: parent.commitsAhead,
          });
        }
      } catch (err) {
        // Fail open: review the normal base..head diff.
        stackedParent = undefined;
        deps.logger?.warn(
          "stacked PR detection failed; using base..head diff",
          { err: err instanceof Error ? err.message : String(err) },
        );
      }
    }
    let scopedBase: { baseSha?: string; baseRev?: string } = stackedParent
      ? { baseSha: stackedParent.parentHeadSha }
      : {};
    if (stackedParent) {
      try {
        const base = await resolveStackedDiffBase({
          worktreePath: primaryWt.worktreePath,
          baseBranch: branches.targetBranch,
          headSha: primaryWt.headSha,
          parentHeadSha: stackedParent.parentHeadSha,
        });
        if (base.excludesBaseMerge) {
          scopedBase = { baseRev: base.rev };
          deps.logger?.info(
            "stacked PR merged a newer base branch; excluding base-branch changes from the scoped diff",
            { prNumber: parsed.number, parentPrNumber: stackedParent.parentPrNumber },
          );
        } else if (base.fallbackReason) {
          deps.logger?.warn(
            "stacked PR base-merge exclusion unavailable; diffing against the parent PR head",
            { prNumber: parsed.number, reason: base.fallbackReason },
          );
        }
      } catch (err) {
        deps.logger?.warn(
          "stacked PR base-merge check failed; diffing against the parent PR head",
          { err: err instanceof Error ? err.message : String(err) },
        );
      }
    }

    if (attempt.allowBaseRestart) {
      // The author may change the base right after opening the PR (seconds after the
      // branches were resolved); diffing against the old base reviews the wrong changes.
      log("review stage: re-check PR base branch");
      const currentBase = await currentPrBaseBranch(request.prUrl, deps);
      if (currentBase && currentBase !== branches.targetBranch) {
        return { kind: "base_branch_changed", from: branches.targetBranch, to: currentBase };
      }
    }

    log("review stage: compute focused diff");
    const diff = await focusedDiff({
      worktreePath: primaryWt.worktreePath,
      targetBranch: branches.targetBranch,
      ...scopedBase,
    });
    log("review stage: focused diff ready");
    const triage = triageDiff(diff);

    const changedPaths = [
      ...triage.reviewable.map((f) => f.path),
      ...triage.excluded.map((f) => f.path),
    ];
    if (deps.config.skipBrainDocsPrs !== false && isBrainDocsOnlyPr(changedPaths)) {
      // Docs-only Brain PR: a clean skip before any indexing or Claude call.
      deps.logger?.info("review skipped: docs-only Brain PR", {
        files: changedPaths.length,
      });
      return {
        reviewId: request.reviewId,
        status: "completed",
        metadata: {
          primaryRepoId: primary.id,
          primaryBranch: branches.primaryBranch,
          targetBranch: branches.targetBranch,
          ticketId,
          companions: companions.map(({ repo: _repo, ...ref }) => ref),
          worktrees: [...worktrees],
          diffChars: diff.length,
          primaryHeadSha: primaryWt.headSha,
          skipReason: "brain_docs_only",
        },
        report: { summary: brainDocsSkipSummary(changedPaths.length), findings: [] },
      };
    }

    // Optional Jira story context (fail open: undefined when unconfigured or on any failure).
    let jiraContext: string | undefined;
    const jiraCfg = deps.config.jiraContext;
    if (triage.reviewable.length > 0 && jiraCfg?.enabled) {
      log("review stage: load Jira story context");
      jiraContext = await loadJiraContextForPr({
        config: jiraCfg,
        title: branches.title,
        headRef: branches.headRef,
        body: branches.body,
        fetchImpl: deps.jiraFetch,
        logger: deps.logger,
      });
    } else if (
      triage.reviewable.length > 0 &&
      jiraCfg?.disabledReason === "missing_credentials" &&
      jiraCfg.requested
    ) {
      deps.logger?.warn(
        "Jira context enabled but JIRA_BASE_URL/JIRA_EMAIL/JIRA_API_TOKEN incomplete; reviewing without Jira context",
      );
    } else if (triage.reviewable.length > 0 && jiraCfg?.disabledReason === "invalid_base_url") {
      deps.logger?.warn("JIRA_BASE_URL is not a valid http(s) URL; reviewing without Jira context");
    }

    const metadata: ReviewMetadata = {
      primaryRepoId: primary.id,
      primaryBranch: branches.primaryBranch,
      targetBranch: branches.targetBranch,
      ticketId,
      companions: companions.map(({ repo: _repo, ...ref }) => ref),
      worktrees: [...worktrees],
      diffChars: diff.length,
      primaryHeadSha: primaryWt.headSha,
      ...(stackedParent ? { stackedParent } : {}),
    };

    if (triage.reviewable.length === 0) {
      // Only noise (lockfiles, generated files, ...) changed: nothing to send to Claude.
      log("review stage: no reviewable files");
      return {
        reviewId: request.reviewId,
        status: "completed",
        metadata,
        report: withStackedNote(noReviewableReport(triage), stackedParent),
      };
    }

    let embedder: ReturnType<typeof createEmbeddingProvider> | null = null;
    if (deps.requireDb) {
      pool = (deps.dbPoolFactory ?? createPool)(deps.config.databaseUrl);
      const index = deps.indexPrDelta ?? indexPrDelta;
      embedder = createEmbeddingProvider(deps.config.embedding);
      const targets: Array<{
        repo: RepoConfig;
        worktreePath: string;
        headSha: string;
        branchTag: string;
        targetBranch: string;
        baseSha?: string;
        baseRev?: string;
      }> = [
        {
          repo: primary,
          worktreePath: primaryWt.worktreePath,
          headSha: primaryWt.headSha,
          branchTag: branches.primaryBranch,
          targetBranch: branches.targetBranch,
          ...scopedBase,
        },
        ...companions.map((c) => ({
          repo: c.repo,
          worktreePath: c.worktreePath,
          headSha: c.headSha,
          branchTag: c.branch,
          targetBranch: c.repo.defaultBaseBranch,
        })),
      ];
      try {
        for (const t of targets) {
          log("review stage: index PR delta");
          await index({
            pool,
            repoId: t.repo.id,
            reviewId: request.reviewId,
            commitSha: t.headSha,
            branchTag: t.branchTag,
            rootDir: t.worktreePath,
            worktreePath: t.worktreePath,
            targetBranch: t.targetBranch,
            ...(typeof t.baseSha === "string" ? { baseSha: t.baseSha } : {}),
            ...(typeof t.baseRev === "string" ? { baseRev: t.baseRev } : {}),
            role: t.repo.role,
            embedder,
          });
        }
      } catch (err) {
        return {
          reviewId: request.reviewId,
          status: "failed",
          error: {
            code: "index_failed",
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    // Optional read-only ososerp-toolbox reference (fail open: unavailable context).
    let toolbox: ToolboxContext = { status: "disabled" };
    if (deps.config.toolboxContext?.enabled) {
      log("review stage: prepare toolbox context");
      toolbox = await prepareToolboxContext(
        {
          config: deps.config.toolboxContext,
          worktreeRoot: deps.config.worktreeRoot,
          reviewId: request.reviewId,
          ticketPattern: deps.config.ticketPattern,
          pr: {
            title: branches.title,
            headRef: branches.headRef,
            targetBranch: branches.targetBranch,
            body: branches.body,
          },
          companions: companions.map((c) => ({ branch: c.branch })),
          repos: deps.config.repos,
          githubToken: deps.config.githubToken,
          ...(deps.listToolboxPulls ? { listOpenPulls: deps.listToolboxPulls } : {}),
          logger: deps.logger,
        },
        toolboxCreated,
      );
    }

    const baseRunClaude = deps.runClaude ?? runClaudeReview;
    const runClaude: typeof runClaudeReview = (opts) =>
      baseRunClaude({ ...opts, prompt: appendToolboxSection(opts.prompt, toolbox) });
    const claudeOpts = {
      claudeCliPath: deps.claudeCliPath,
      mcpServerCommand: deps.mcpServerCommand,
      mcpServerArgs: deps.mcpServerArgs,
      timeoutMs: deps.config.reviewTimeoutMs,
      cwd: primaryWt.worktreePath,
      addDirs: [...companions.map((c) => c.worktreePath), ...toolboxAddDirs(toolbox)],
    };

    // Clustered review needs the PR index (pool); without it, use the single call.
    if (pool && embedder && shouldUseLargeReview(triage, deps.config.largeReview)) {
      log("review stage: run clustered large-PR review");
      const large = await reviewLarge({
        request,
        metadata,
        config: deps.config,
        triage,
        pool,
        embedder,
        primaryWorktree: primaryWt.worktreePath,
        claude: claudeOpts,
        runClaude,
        log,
        jiraContext,
      });
      if (large.coverage) {
        metadata.largeReview = {
          clusters: large.coverage.totalClusters,
          reviewedClusters: large.coverage.reviewedClusters,
          excludedFiles: large.coverage.excluded.length,
          unreviewedFiles: large.coverage.unreviewedFiles.length,
        };
      }
      if (large.status === "failed") {
        return {
          reviewId: request.reviewId,
          status: "failed",
          metadata,
          diagnostics: large.diagnostics,
          error: large.error,
        };
      }
      return {
        reviewId: request.reviewId,
        status: "completed",
        metadata,
        report: withStackedNote(
          stackedParent ? scopeReportToStackedDiff(large.report, diff, primary, deps.logger) : large.report,
          stackedParent,
        ),
        diagnostics: large.diagnostics,
      };
    }

    const prompt = buildReviewPrompt({
      request,
      metadata,
      // Noise (lockfiles, generated code, ...) is filtered out of the single-pass diff too.
      diff: triage.reviewable.map((f) => f.diff).join("\n"),
      primaryWorktree: primaryWt.worktreePath,
      backendRepoIds: repoIdsByRole(deps.config, "backend"),
      frontendRepoIds: repoIdsByRole(deps.config, "frontend"),
      jiraContext,
      excludedFiles: triage.excluded,
    });
    log("review stage: run Claude review");
    const claude = await runClaude({ ...claudeOpts, prompt });
    log("review stage: Claude review returned");

    if (claude.timedOut) {
      return {
        reviewId: request.reviewId,
        status: "failed",
        metadata,
        claudeStdout: claude.stdout,
        diagnostics: tryDiagnosticsFromStdout(claude.stdout),
        error: {
          code: "claude_timeout",
          message: claude.stderr || "Claude Code review timed out",
        },
      };
    }

    if (claude.exitCode !== 0) {
      return {
        reviewId: request.reviewId,
        status: "failed",
        metadata,
        claudeStdout: claude.stdout,
        diagnostics: tryDiagnosticsFromStdout(claude.stdout),
        error: {
          code: "claude_failed",
          message: claude.stderr || `Claude exited ${claude.exitCode}`,
        },
      };
    }

    log("review stage: parse Claude output");
    const claudeOutput = parseClaudeReviewOutput(claude.stdout);
    if (!claudeOutput.ok) {
      return {
        reviewId: request.reviewId,
        status: "failed",
        metadata,
        claudeStdout: claude.stdout,
        diagnostics: claudeOutput.diagnostics,
        error: {
          code:
            claudeOutput.code === "claude_envelope_error"
              ? "claude_failed"
              : "invalid_review_output",
          message: claudeOutput.message,
        },
      };
    }

    // Files filtered out as noise never reach the prompt; name them in the summary (zero tokens).
    const exclusionCoverage = formatCoverage({
      totalClusters: 0,
      reviewedClusters: 0,
      unreviewedFiles: [],
      excluded: triage.excluded,
      truncatedFiles: [],
    });
    const report = exclusionCoverage
      ? { ...claudeOutput.report, summary: `${claudeOutput.report.summary}\n\n${exclusionCoverage}` }
      : claudeOutput.report;

    const scopedReport = withStackedNote(
      stackedParent ? scopeReportToStackedDiff(report, diff, primary, deps.logger) : report,
      stackedParent,
    );

    return {
      reviewId: request.reviewId,
      status: "completed",
      metadata,
      claudeStdout: claude.stdout,
      report: scopedReport,
      diagnostics: claudeOutput.diagnostics,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code =
      err instanceof UnknownRepositoryError
        ? err.code
        : "review_error";
    return {
      reviewId: request.reviewId,
      status: "failed",
      error: { code, message },
    };
  } finally {
    try {
      await cleanup();
    } catch {
      // never throw from finally
    }
  }
}
