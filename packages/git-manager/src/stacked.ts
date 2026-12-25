import { execa } from "execa";

/** An open pull request of the primary repo, as returned by the GitHub list-pulls API. */
export type OpenPull = {
  number: number;
  draft: boolean;
  headRef: string;
  headSha: string;
  baseRef: string;
  updatedAt: string;
};

export type StackParent = {
  parentPrNumber: number;
  parentBranch: string;
  parentHeadSha: string;
  originalBaseBranch: string;
  /** Commits on the PR head that are not on the parent head. */
  commitsAhead: number;
};

function normalizeTarget(targetBranch: string): string {
  return targetBranch.startsWith("origin/") ? targetBranch : `origin/${targetBranch}`;
}

async function git(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string }> {
  const result = await execa("git", args, {
    cwd,
    reject: false,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 60_000,
  });
  return { ok: result.exitCode === 0, stdout: String(result.stdout ?? "").trim() };
}

async function hasCommit(cwd: string, sha: string): Promise<boolean> {
  return (await git(cwd, ["cat-file", "-e", `${sha}^{commit}`])).ok;
}

async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  return (await git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant])).ok;
}

/**
 * Makes sure `sha` is available locally. Open PR heads are normally fetched by
 * `git fetch origin`, but fork PRs (or heads pushed after the fetch) are only
 * reachable through `refs/pull/<n>/head`.
 */
async function ensureCommit(cwd: string, sha: string, prNumber: number): Promise<boolean> {
  if (await hasCommit(cwd, sha)) {
    return true;
  }
  await git(cwd, ["fetch", "--no-tags", "origin", `refs/pull/${prNumber}/head`]);
  return hasCommit(cwd, sha);
}

async function sharesHistoryWithBase(cwd: string, baseMergeBase: string, p: string): Promise<boolean> {
  const mb = await git(cwd, ["merge-base", baseMergeBase, p]);
  return mb.ok && mb.stdout.length > 0;
}

/**
 * Finds the closest open PR stacked below the PR under review.
 *
 * A candidate open PR with head P (same repo, same base branch) is a strict
 * stack parent of `headSha` when:
 *  - P != head and P != merge-base(base, head),
 *  - P is an ancestor of head,
 *  - P is not contained in the base branch (P is not an ancestor of base), and
 *  - P shares history with the base branch (excludes unrelated histories).
 *
 * P does not need to contain merge-base(base, head): the stacked PR may have
 * merged a newer base branch after branching from P.
 * Among parents, the one with the fewest commits to head wins; ties go to the
 * most recently updated PR, then the highest PR number.
 *
 * Returns null when there is no parent. Throws only on unexpected git failures
 * of the base/head themselves; callers treat failures as "no parent".
 */
export async function findStackParent(opts: {
  worktreePath: string;
  baseBranch: string;
  headSha: string;
  currentPrNumber: number;
  pulls: OpenPull[];
  onCandidateError?: (pull: OpenPull, message: string) => void;
}): Promise<StackParent | null> {
  const cwd = opts.worktreePath;
  const baseRef = normalizeTarget(opts.baseBranch);
  const head = (await git(cwd, ["rev-parse", `${opts.headSha}^{commit}`]));
  if (!head.ok) {
    throw new Error(`Could not resolve PR head ${opts.headSha}`);
  }
  const headSha = head.stdout;
  const mb = await git(cwd, ["merge-base", baseRef, headSha]);
  if (!mb.ok || !mb.stdout) {
    throw new Error(`Could not compute merge base of ${baseRef} and ${headSha}`);
  }
  const baseMergeBase = mb.stdout;

  const baseName = opts.baseBranch.replace(/^origin\//, "");
  const candidates = opts.pulls.filter(
    (p) =>
      p.number !== opts.currentPrNumber &&
      p.baseRef === baseName &&
      /^[0-9a-f]{7,64}$/i.test(p.headSha),
  );

  const parents: Array<StackParent & { updatedAt: string }> = [];
  for (const pull of candidates) {
    try {
      if (!(await ensureCommit(cwd, pull.headSha, pull.number))) {
        opts.onCandidateError?.(pull, "candidate head commit unavailable");
        continue;
      }
      const p = (await git(cwd, ["rev-parse", `${pull.headSha}^{commit}`])).stdout;
      if (!p || p === headSha || p === baseMergeBase) {
        continue;
      }
      // P must carry commits of its own that are not on the base branch.
      // Deliberately NOT "merge-base(base, head) is an ancestor of P": when the
      // stacked PR merged a newer base branch (e.g. ososerp-web #7506 merging
      // fsc/v14/sprint-17 on top of #7483), that merge base is newer than P and
      // the real parent would be rejected. Requiring P to be outside the base
      // still excludes base commits, merged parents, and PRs merged into base.
      if (await isAncestor(cwd, p, baseRef)) {
        continue;
      }
      if (!(await sharesHistoryWithBase(cwd, baseMergeBase, p))) {
        continue;
      }
      if (!(await isAncestor(cwd, p, headSha))) {
        continue;
      }
      const count = await git(cwd, ["rev-list", "--count", `${p}..${headSha}`]);
      if (!count.ok) {
        opts.onCandidateError?.(pull, "rev-list failed");
        continue;
      }
      parents.push({
        parentPrNumber: pull.number,
        parentBranch: pull.headRef,
        parentHeadSha: p,
        originalBaseBranch: baseName,
        commitsAhead: Number(count.stdout),
        updatedAt: pull.updatedAt,
      });
    } catch (err) {
      opts.onCandidateError?.(pull, err instanceof Error ? err.message : String(err));
    }
  }

  parents.sort(
    (a, b) =>
      a.commitsAhead - b.commitsAhead ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      b.parentPrNumber - a.parentPrNumber,
  );
  const best = parents[0];
  if (!best) {
    return null;
  }
  const { updatedAt: _updatedAt, ...parent } = best;
  return parent;
}

export type StackedDiffBase = {
  /** Revision to diff against HEAD: the parent head, or a synthetic merge tree. */
  rev: string;
  /**
   * True when the stacked PR merged base-branch commits that the parent head
   * does not contain. rev is then the tree of merging the parent head with
   * merge-base(base, head), so base-branch changes are excluded as well.
   */
  excludesBaseMerge: boolean;
  /** Set when the synthetic merge could not be built and rev fell back to the parent head. */
  fallbackReason?: string;
};

/**
 * Chooses the revision whose diff to HEAD is "this PR's own changes" on top of
 * a stacked parent.
 *
 *  - Parent already contains everything the PR took from the base branch:
 *    parent..HEAD is exactly the PR's own commits.
 *  - The PR merged a newer base branch after branching from the parent (the
 *    parent does not contain merge-base(base, head)): parent..HEAD would also
 *    show the merged base-branch changes. Instead diff against the tree
 *    produced by merging the parent head with merge-base(base, head), i.e.
 *    "parent + base updates". Conflict resolutions made by the PR's merge
 *    commit still show up as the PR's own changes.
 *
 * Never throws for merge problems; falls back to the parent head.
 */
export async function resolveStackedDiffBase(opts: {
  worktreePath: string;
  baseBranch: string;
  headSha: string;
  parentHeadSha: string;
}): Promise<StackedDiffBase> {
  const cwd = opts.worktreePath;
  const parent = opts.parentHeadSha;
  const baseRef = normalizeTarget(opts.baseBranch);
  const mb = await git(cwd, ["merge-base", baseRef, opts.headSha]);
  if (!mb.ok || !mb.stdout) {
    return { rev: parent, excludesBaseMerge: false, fallbackReason: "merge base unavailable" };
  }
  if (await isAncestor(cwd, mb.stdout, parent)) {
    return { rev: parent, excludesBaseMerge: false };
  }
  const merged = await execa("git", ["merge-tree", "--write-tree", parent, mb.stdout], {
    cwd,
    reject: false,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout: 60_000,
  });
  const tree = String(merged.stdout ?? "").split("\n")[0]?.trim() ?? "";
  if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/i.test(tree)) {
    return { rev: parent, excludesBaseMerge: false, fallbackReason: "merge-tree failed" };
  }
  // Exit code 1 means conflicts: the tree contains conflict markers, so keep
  // the plain parent diff rather than showing conflict markers as changes.
  if (merged.exitCode !== 0) {
    return {
      rev: parent,
      excludesBaseMerge: false,
      fallbackReason: "parent head conflicts with the merged base branch",
    };
  }
  return { rev: tree, excludesBaseMerge: true };
}
