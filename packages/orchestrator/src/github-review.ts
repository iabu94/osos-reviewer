import type { FindingSeverity, ReviewResult } from "@osos-reviewer/shared";
import { fetchGithubPullDetails } from "./github-pr.js";
import {
  buildGithubReviewPayload,
  DEFAULT_MIN_ACTIONABLE_SEVERITY,
  partitionFindings,
  reviewIdMarker,
} from "./github-review-markdown.js";

export class GithubDeliveryError extends Error {
  readonly code = "github_delivery_failed" as const;

  constructor(message: string) {
    super(`github_delivery_failed: ${message}`);
    this.name = "GithubDeliveryError";
  }
}

export type GithubReviewLabel =
  | typeof ORP_REVIEW_PENDING_LABEL
  | typeof ORP_REVIEW_COMPLETED_LABEL;

export type GithubReviewPostResult = {
  status: "created" | "skipped";
  title: string;
  headSha: string;
  htmlUrl?: string;
  /** orp-review label applied after delivery; null when the review failed. */
  label?: GithubReviewLabel | null;
};

export type GithubReviewPoster = {
  postReview(input: {
    prUrl: string;
    result: ReviewResult;
  }): Promise<GithubReviewPostResult>;
};

/** Applied when a completed review reported actionable findings (a COMMENT review is posted). */
export const ORP_REVIEW_PENDING_LABEL = "orp-review:pending";
/** Applied when a completed review reported no actionable findings (no review is posted). */
export const ORP_REVIEW_COMPLETED_LABEL = "orp-review:completed";
export const ORP_REVIEW_LABELS = [
  ORP_REVIEW_PENDING_LABEL,
  ORP_REVIEW_COMPLETED_LABEL,
] as const;

function githubHeaders(token: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
  };
}

type LabelTarget = {
  owner: string;
  repo: string;
  number: number;
  token: string;
  fetchImpl: typeof fetch;
};

function labelsUrl(t: LabelTarget): string {
  return `https://api.github.com/repos/${t.owner}/${t.repo}/issues/${t.number}/labels`;
}

async function addLabel(t: LabelTarget, label: GithubReviewLabel): Promise<void> {
  const res = await t.fetchImpl(labelsUrl(t), {
    method: "POST",
    headers: {
      ...githubHeaders(t.token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ labels: [label] }),
  });
  if (!res.ok) {
    throw new GithubDeliveryError(
      `add label ${label} failed with status ${res.status}`,
    );
  }
}

async function removeLabel(
  t: LabelTarget,
  label: GithubReviewLabel,
): Promise<void> {
  const res = await t.fetchImpl(
    `${labelsUrl(t)}/${encodeURIComponent(label)}`,
    {
      method: "DELETE",
      headers: githubHeaders(t.token),
    },
  );
  // 404: the label is not on the PR (or does not exist in the repo).
  if (!res.ok && res.status !== 404) {
    throw new GithubDeliveryError(
      `remove label ${label} failed with status ${res.status}`,
    );
  }
}

async function applyLabelState(
  t: LabelTarget,
  label: GithubReviewLabel,
): Promise<void> {
  const opposite =
    label === ORP_REVIEW_PENDING_LABEL
      ? ORP_REVIEW_COMPLETED_LABEL
      : ORP_REVIEW_PENDING_LABEL;
  await addLabel(t, label);
  await removeLabel(t, opposite);
}

export function hasFindings(result: ReviewResult): boolean {
  return (result.report?.findings?.length ?? 0) > 0;
}

/**
 * True when the review has at least one finding at or above `minActionableSeverity`
 * (default `medium`). Low/info-only reviews are not actionable.
 */
export function hasActionableFindings(
  result: ReviewResult,
  minActionableSeverity: FindingSeverity = DEFAULT_MIN_ACTIONABLE_SEVERITY,
): boolean {
  return (
    partitionFindings(result.report?.findings ?? [], minActionableSeverity)
      .actionable.length > 0
  );
}

export function createGithubReviewPoster(opts: {
  token: string;
  fetchImpl?: typeof fetch;
  /** Minimum severity posted inline and required for orp-review:pending (default `medium`). */
  minActionableSeverity?: FindingSeverity;
}): GithubReviewPoster {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const minActionableSeverity =
    opts.minActionableSeverity ?? DEFAULT_MIN_ACTIONABLE_SEVERITY;

  return {
    async postReview({ prUrl, result }) {
      const details = await fetchGithubPullDetails(prUrl, {
        token: opts.token,
        fetchImpl,
      });
      const target: LabelTarget = {
        owner: details.owner,
        repo: details.repo,
        number: details.number,
        token: opts.token,
        fetchImpl,
      };
      const base = { title: details.title, headSha: details.headSha };

      if (result.status !== "completed") {
        // Failed reviews: post the failure COMMENT review, never label.
        const posted = await postCommentReview(details, result);
        return { ...posted, label: null };
      }

      if (!hasActionableFindings(result, minActionableSeverity)) {
        // Clean or minor-only review: no GitHub review is posted; mark completed.
        await applyLabelState(target, ORP_REVIEW_COMPLETED_LABEL);
        return { status: "skipped", ...base, label: ORP_REVIEW_COMPLETED_LABEL };
      }

      const posted = await postCommentReview(details, result);
      await applyLabelState(target, ORP_REVIEW_PENDING_LABEL);
      return { ...posted, label: ORP_REVIEW_PENDING_LABEL };
    },
  };

  async function postCommentReview(
    details: Awaited<ReturnType<typeof fetchGithubPullDetails>>,
    result: ReviewResult,
  ): Promise<GithubReviewPostResult> {
    const listUrl = `https://api.github.com/repos/${details.owner}/${details.repo}/pulls/${details.number}/reviews`;
    const listRes = await fetchImpl(listUrl, {
      headers: githubHeaders(opts.token),
    });
    if (!listRes.ok) {
      throw new GithubDeliveryError(
        `list reviews failed with status ${listRes.status}`,
      );
    }
    const existing = (await listRes.json()) as Array<{ body?: string | null }>;
    const marker = reviewIdMarker(result.reviewId);
    const alreadyPosted = existing.some((r) =>
      (r.body ?? "").includes(marker),
    );

    if (alreadyPosted) {
      return {
        status: "skipped",
        title: details.title,
        headSha: details.headSha,
      };
    }

    const payload = buildGithubReviewPayload(result, details, {
      minActionableSeverity,
    });
    const postRes = await fetchImpl(listUrl, {
      method: "POST",
      headers: {
        ...githubHeaders(opts.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (
      !postRes.ok &&
      postRes.status === 422 &&
      payload.comments.length > 0
    ) {
      // GitHub rejects the whole review when an inline comment is not on a
      // diff line (e.g. a stacked commit later reverted on the PR). Keep the
      // review by moving the inline comments into the body.
      const fallback = {
        ...payload,
        body: [
          payload.body,
          "",
          "### Inline comments moved to summary (not on a PR diff line)",
          ...payload.comments.map(
            (c) =>
              `- \`${c.path}:${c.start_line ?? c.line}${c.start_line != null ? `-${c.line}` : ""}\`\n\n${c.body}`,
          ),
        ].join("\n"),
        comments: [],
      };
      const retryRes = await fetchImpl(listUrl, {
        method: "POST",
        headers: {
          ...githubHeaders(opts.token),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(fallback),
      });
      if (!retryRes.ok) {
        throw new GithubDeliveryError(
          `create review failed with status ${postRes.status} (retry without inline comments: ${retryRes.status})`,
        );
      }
      const retried = (await retryRes.json()) as { html_url?: string };
      return {
        status: "created",
        title: details.title,
        headSha: details.headSha,
        ...(typeof retried.html_url === "string"
          ? { htmlUrl: retried.html_url }
          : {}),
      };
    }
    if (!postRes.ok) {
      throw new GithubDeliveryError(
        `create review failed with status ${postRes.status}`,
      );
    }
    const created = (await postRes.json()) as { html_url?: string };
    return {
      status: "created",
      title: details.title,
      headSha: details.headSha,
      ...(typeof created.html_url === "string"
        ? { htmlUrl: created.html_url }
        : {}),
    };
  }
}
