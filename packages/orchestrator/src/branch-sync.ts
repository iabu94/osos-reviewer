/**
 * Conservative detection of branch-sync / promotion chore PRs that should be
 * skipped by automated webhook reviews (e.g. promoting `fsc/v14/feature` to
 * `fsc/v14/qa`, or syncing `fsc/v14/feature-pre-angular-update` with
 * `fsc/v14/qa`). Normal feature PRs, stacked PRs, and cherry-picks are never
 * matched.
 */

export type BranchSyncDetection = {
  isSync: boolean;
  reason?: "long_lived_branch_to_branch" | "branch_sync_title";
};

const LONG_LIVED_BRANCH_PATTERNS: readonly RegExp[] = [
  /^(?:main|master|develop|dev|qa|staging|prod|production)$/i,
  /^version\/\d+(?:\.\d+)*$/i,
  /^[a-z0-9-]+\/v\d+\/(?:sprint-\d+|feature(?:-[a-z0-9-]+)?|qa|staging|release(?:-[a-z0-9-]+)?|main|develop)$/i,
  /^release\/[a-z0-9._-]+$/i,
];

const CHERRY_PICK_RE = /\bcherry[- ]?pick\b/i;

const BRANCH_SYNC_TITLE_PATTERNS: readonly RegExp[] = [
  /\bsync(?:ing)?\s+\S+\s+(?:with|to|into|from)\s+\S+/i,
  /\bmerge(?:d|ing)?\s+(?:branch\s+)?[`'"]?(?:version\/|[a-z0-9-]+\/v\d+\/|main|master|develop|qa|staging|release\/)\S*[`'"]?\s+(?:into|to|with)\s+/i,
  /\b(?:ship(?:ping)?|promot(?:e|ing))\b.*\b(?:feature|sprint|develop|qa|staging|release|version)\b.*\b(?:to|into)\b.*\b(?:qa|staging|release|prod|production|version|feature|main|master)\b/i,
];

function normalizeRef(ref: string | undefined): string {
  return (ref ?? "").trim().replace(/^origin\//i, "");
}

/** True when `ref` matches a known long-lived integration, sprint, QA, or release branch. */
export function isLongLivedBranch(ref: string | undefined): boolean {
  const normalized = normalizeRef(ref);
  if (!normalized) return false;
  return LONG_LIVED_BRANCH_PATTERNS.some((re) => re.test(normalized));
}

/**
 * Returns `{ isSync: true, reason }` when a PR is a branch-sync or branch-promotion
 * chore rather than a normal feature/fix/cherry-pick PR.
 */
export function detectBranchSyncPr(input: {
  headRef?: string;
  baseRef?: string;
  title?: string;
}): BranchSyncDetection {
  const title = (input.title ?? "").trim();
  if (CHERRY_PICK_RE.test(title)) {
    return { isSync: false };
  }

  const headLongLived = isLongLivedBranch(input.headRef);
  const baseLongLived = isLongLivedBranch(input.baseRef);

  if (headLongLived && baseLongLived) {
    return { isSync: true, reason: "long_lived_branch_to_branch" };
  }

  if (baseLongLived && title && BRANCH_SYNC_TITLE_PATTERNS.some((re) => re.test(title))) {
    return { isSync: true, reason: "branch_sync_title" };
  }

  return { isSync: false };
}
