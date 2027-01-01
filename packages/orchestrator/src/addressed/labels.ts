import { githubHeaders, type GithubApiOpts } from "../github-pr.js";
import { GithubDeliveryError, ORP_REVIEW_PENDING_LABEL } from "../github-review.js";
import { parsePrUrl } from "../review.js";

export const AGENT_REVIEW_ADDRESSED_LABEL = "agent-review:addressed";
export const AGENT_REVIEW_APPROVED_LABEL = "agent-review:approved";
export const GB_REVIEW_PENDING_LABEL = "gb-review:pending";

function labelsUrl(prUrl: string): string {
  const { owner, repo, number } = parsePrUrl(prUrl);
  return `https://api.github.com/repos/${owner}/${repo}/issues/${number}/labels`;
}

export async function addPrLabel(
  prUrl: string,
  label: string,
  opts: GithubApiOpts,
): Promise<void> {
  const res = await (opts.fetchImpl ?? fetch)(labelsUrl(prUrl), {
    method: "POST",
    headers: { ...githubHeaders(opts.token), "Content-Type": "application/json" },
    body: JSON.stringify({ labels: [label] }),
  });
  if (!res.ok) {
    throw new GithubDeliveryError(`add label ${label} failed with status ${res.status}`);
  }
}

export async function removePrLabel(
  prUrl: string,
  label: string,
  opts: GithubApiOpts,
): Promise<void> {
  const res = await (opts.fetchImpl ?? fetch)(
    `${labelsUrl(prUrl)}/${encodeURIComponent(label)}`,
    { method: "DELETE", headers: githubHeaders(opts.token) },
  );
  // 404: the label is not on the PR (or does not exist in the repo).
  if (!res.ok && res.status !== 404) {
    throw new GithubDeliveryError(`remove label ${label} failed with status ${res.status}`);
  }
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
