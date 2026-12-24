import { execa } from "execa";

function normalizeTarget(targetBranch: string): string {
  return targetBranch.startsWith("origin/") ? targetBranch : `origin/${targetBranch}`;
}

const SHA_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;

export type DiffRangeOpts = {
  worktreePath: string;
  targetBranch: string;
  /**
   * Explicit base commit (e.g. a stacked parent PR head). When set, the diff is
   * `baseSha...HEAD` instead of `origin/<targetBranch>...HEAD`.
   */
  baseSha?: string;
  /**
   * Revision (commit or tree) diffed directly against HEAD: "baseRev HEAD".
   * Used for the synthetic "stacked parent + merged base" tree. Takes
   * precedence over baseSha.
   */
  baseRev?: string;
};

/**
 * Revision range for the focused diff. `A...HEAD` is the diff from
 * merge-base(A, HEAD) to HEAD; for a stacked parent that is an ancestor of
 * HEAD this equals `parent..HEAD`.
 */
/** Space-separated revision arguments for git diff. */
function diffRange(opts: DiffRangeOpts): string {
  if (opts.baseRev) {
    if (!SHA_RE.test(opts.baseRev)) {
      throw new Error("Invalid baseRev " + JSON.stringify(opts.baseRev));
    }
    return opts.baseRev + " HEAD";
  }
  if (opts.baseSha) {
    if (!SHA_RE.test(opts.baseSha)) {
      throw new Error(`Invalid baseSha "${opts.baseSha}"`);
    }
    return `${opts.baseSha}...HEAD`;
  }
  return `${normalizeTarget(opts.targetBranch)}...HEAD`;
}

export async function focusedDiff(opts: DiffRangeOpts): Promise<string> {
  const { stdout } = await execa(
    "git",
    ["diff", ...diffRange(opts).split(" "), "-U2"],
    { cwd: opts.worktreePath },
  );
  return stdout;
}

/** Paths changed on HEAD relative to the merge base with the target branch (or `baseSha`). */
export async function listChangedFiles(
  opts: DiffRangeOpts,
): Promise<{ addedOrModified: string[]; deleted: string[] }> {
  const range = diffRange(opts);
  const names = async (filter: string): Promise<string[]> => {
    const { stdout } = await execa(
      "git",
      ["diff", "--name-only", `--diff-filter=${filter}`, ...range.split(" ")],
      { cwd: opts.worktreePath },
    );
    return stdout.split("\n").filter((line) => line.length > 0);
  };
  const [addedOrModified, deleted] = await Promise.all([
    names("ACMR"),
    names("D"),
  ]);
  return { addedOrModified, deleted };
}
