import type { GithubApiOpts } from "../github-pr.js";
import {
  addLabel,
  ORP_REVIEW_PENDING_LABEL,
  removeLabel,
  type LabelTarget,
} from "../github-review.js";
import { parsePrUrl } from "../review.js";

export const AGENT_REVIEW_ADDRESSED_LABEL = "agent-review:addressed";
export const AGENT_REVIEW_APPROVED_LABEL = "agent-review:approved";
export const GB_REVIEW_PENDING_LABEL = "gb-review:pending";

function labelTarget(prUrl: string, opts: GithubApiOpts): LabelTarget {
  const { owner, repo, number } = parsePrUrl(prUrl);
  return { owner, repo, number, token: opts.token, fetchImpl: opts.fetchImpl ?? fetch };
}

export async function addPrLabel(
  prUrl: string,
  label: string,
  opts: GithubApiOpts,
): Promise<void> {
  await addLabel(labelTarget(prUrl, opts), label);
}

/** A label that is not on the PR counts as removed. */
export async function removePrLabel(
  prUrl: string,
  label: string,
  opts: GithubApiOpts,
): Promise<void> {
  await removeLabel(labelTarget(prUrl, opts), label);
}

/** Removes the labels left by earlier reviews. Tries all of them, then throws the first failure. */
export async function clearLabelsForRecheck(prUrl: string, opts: GithubApiOpts): Promise<void> {
  const results = await Promise.allSettled(
    [ORP_REVIEW_PENDING_LABEL, GB_REVIEW_PENDING_LABEL, AGENT_REVIEW_APPROVED_LABEL].map(
      (label) => removePrLabel(prUrl, label, opts),
    ),
  );
  const failed = results.find((r) => r.status === "rejected");
  if (failed) {
    throw failed.reason;
  }
}
