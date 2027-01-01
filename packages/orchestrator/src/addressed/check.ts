import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  createWorktree,
  focusedDiff,
  removeWorktree,
  resolvePrTicketIds,
} from "@osos-reviewer/git-manager";
import type { RepoConfig } from "@osos-reviewer/shared";
import { runClaudeReview } from "../claude.js";
import { triageDiff, type TriageResult } from "../large-review/index.js";
import { parseClaudeEnvelope } from "../parse-claude.js";
import {
  findPrimaryRepo,
  parsePrUrl,
  REVIEW_ID_RE,
  selectPrCompanions,
  type ReviewDeps,
} from "../review.js";
import type { PrComment } from "./comments.js";
import {
  buildAddressedPrompt,
  openItems,
  parseVerdicts,
  VERDICTS_JSON_SCHEMA,
  type OpenItem,
} from "./verdicts.js";

export type AddressedOutcome =
  | { kind: "approved"; headSha: string; checked: number }
  | { kind: "open"; headSha: string; checked: number; open: OpenItem[] }
  | { kind: "unchecked"; code: string; reason: string; retryable: boolean };

export type AddressedCheckDeps = {
  review: ReviewDeps;
  fetchComments: (prUrl: string) => Promise<PrComment[]>;
  fetchHeadSha: (prUrl: string) => Promise<string>;
};

/** `reason` is shown on the PR, so it is fixed text; raw errors are only logged. */
const UNCHECKED = {
  no_comments: { reason: "There are no comments on this PR to check.", retryable: false },
  new_commits: { reason: "New commits were pushed during the check.", retryable: false },
  new_comments: { reason: "Comments were added or edited during the check.", retryable: true },
  claude_timeout: { reason: "The check timed out.", retryable: true },
  check_failed: { reason: "The check failed.", retryable: false },
} as const;

function unchecked(code: keyof typeof UNCHECKED): AddressedOutcome {
  return { kind: "unchecked", code, ...UNCHECKED[code] };
}

/** Whole-file diffs that fit in `maxChars`, files with comments first. The rest are omitted. */
function selectDiff(
  triage: TriageResult,
  comments: readonly PrComment[],
  maxChars: number,
): { diff: string; omittedFiles: string[] } {
  const commented = new Set(comments.map((c) => c.path));
  const files = [
    ...triage.reviewable.filter((f) => commented.has(f.path)),
    ...triage.reviewable.filter((f) => !commented.has(f.path)),
  ];
  const included: string[] = [];
  const omittedFiles: string[] = [];
  let chars = 0;
  for (const file of files) {
    if (chars + file.chars > maxChars) {
      omittedFiles.push(file.path);
      continue;
    }
    chars += file.chars;
    included.push(file.diff);
  }
  omittedFiles.push(...triage.excluded.map((f) => f.path));
  return { diff: included.join("\n"), omittedFiles };
}

/** Bodies of all comments and replies, so a reply matches even if its root was deleted. */
function bodiesByKey(comments: readonly PrComment[]): Map<string, string> {
  return new Map(comments.flatMap((c) => [c, ...c.replies]).map((c) => [c.key, c.body]));
}

/** Checks out the PR and its companions in `reviewDir`, asks Claude, and decides. */
async function checkInDir(
  request: { prUrl: string; reviewId: string },
  deps: AddressedCheckDeps,
  comments: readonly PrComment[],
  reviewDir: string,
  worktrees: Array<{ repoPath: string; worktreePath: string }>,
): Promise<AddressedOutcome> {
  const { review } = deps;
  const { config } = review;
  const pr = parsePrUrl(request.prUrl);
  const primary = findPrimaryRepo(config, pr.owner, pr.repo);
  const branches = await review.getPrBranches(request.prUrl);
  const companions = await selectPrCompanions({
    deps: review,
    primary,
    prNumber: pr.number,
    branches,
    ticketIds: resolvePrTicketIds({
      title: branches.title,
      headRef: branches.headRef,
      pattern: config.ticketPattern,
    }),
  });

  const addWorktree = (repo: RepoConfig, branch: string, fetch: boolean) => {
    // Recorded first, so a worktree that fails halfway is removed too.
    worktrees.push({ repoPath: repo.localPath, worktreePath: join(reviewDir, repo.id) });
    return createWorktree({
      repoPath: repo.localPath,
      worktreeRoot: config.worktreeRoot,
      reviewId: request.reviewId,
      repoId: repo.id,
      branch,
      fetch,
    });
  };
  const { worktreePath, headSha } = await addWorktree(primary, branches.primaryBranch, true);
  const companionWorktrees: string[] = [];
  for (const { repo, branch } of companions) {
    // selectPrCompanions has just fetched the companion repos.
    companionWorktrees.push((await addWorktree(repo, branch, false)).worktreePath);
  }

  const diff = await focusedDiff({ worktreePath, targetBranch: branches.targetBranch });
  const claude = await (review.runClaude ?? runClaudeReview)({
    prompt: buildAddressedPrompt({
      comments,
      ...selectDiff(triageDiff(diff), comments, config.largeReview.singlePassMaxChars),
      primaryWorktree: worktreePath,
      companionWorktrees,
    }),
    claudeCliPath: review.claudeCliPath,
    mcpServerCommand: review.mcpServerCommand,
    mcpServerArgs: review.mcpServerArgs,
    timeoutMs: config.reviewTimeoutMs,
    cwd: worktreePath,
    addDirs: companionWorktrees,
    jsonSchema: VERDICTS_JSON_SCHEMA,
    model: config.addressedReviewModel ?? "sonnet",
    readOnly: true,
  });
  if (claude.timedOut) {
    return unchecked("claude_timeout");
  }
  if (claude.exitCode !== 0) {
    throw new Error(claude.stderr || `Claude exited ${claude.exitCode}`);
  }
  const envelope = parseClaudeEnvelope(claude.stdout);
  if (!envelope.ok) {
    throw new Error(envelope.message);
  }
  const open = openItems(comments, parseVerdicts(envelope.structuredOutput));

  // The verdicts only hold for the commit and the comments that were checked.
  if ((await deps.fetchHeadSha(request.prUrl)) !== headSha) {
    return unchecked("new_commits");
  }
  const checked = bodiesByKey(comments);
  const current = bodiesByKey(await deps.fetchComments(request.prUrl));
  if ([...current].some(([key, body]) => checked.get(key) !== body)) {
    return unchecked("new_comments");
  }

  return open.length === 0
    ? { kind: "approved", headSha, checked: comments.length }
    : { kind: "open", headSha, checked: comments.length, open };
}

/** Checks whether every comment on a PR was addressed. Never throws. */
export async function runAddressedCheck(
  request: { prUrl: string; reviewId: string },
  deps: AddressedCheckDeps,
): Promise<AddressedOutcome> {
  const { worktreeRoot } = deps.review.config;
  const worktrees: Array<{ repoPath: string; worktreePath: string }> = [];
  let claimedDir: string | undefined;
  try {
    const comments = await deps.fetchComments(request.prUrl);
    if (comments.length === 0) {
      return unchecked("no_comments");
    }
    if (!REVIEW_ID_RE.test(request.reviewId)) {
      throw new Error(`Invalid reviewId "${request.reviewId}"`);
    }
    await mkdir(worktreeRoot, { recursive: true });
    const reviewDir = join(worktreeRoot, request.reviewId);
    // Not recursive, so a directory another review is using is an error.
    await mkdir(reviewDir, { recursive: false });
    claimedDir = reviewDir;
    return await checkInDir(request, deps, comments, reviewDir, worktrees);
  } catch (err) {
    deps.review.logger?.error("addressed check failed", {
      err: err instanceof Error ? err.message : String(err),
    });
    return unchecked("check_failed");
  } finally {
    for (const worktree of worktrees) {
      await removeWorktree(worktree); // best-effort, does not throw
    }
    if (claimedDir) {
      await rm(claimedDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
