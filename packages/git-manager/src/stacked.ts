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

/**
 * Finds the closest open PR stacked below the PR under review.
 *
 * A candidate open PR with head P (same repo, same base branch) is a strict
 * stack parent of `headSha` when:
 *  - P != head and P != merge-base(base, head),
 *  - merge-base(base, head) is an ancestor of P, and
 *  - P is an ancestor of head.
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
      if (!(await isAncestor(cwd, baseMergeBase, p))) {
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
