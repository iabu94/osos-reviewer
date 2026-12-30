import type { FindingSeverity, ReviewResult } from "@osos-reviewer/shared";
import { fetchGithubPullDetails } from "./github-pr.js";
import {
  buildGithubReviewPayload,
  DEFAULT_MIN_ACTIONABLE_SEVERITY,
  partitionFindings,
  payloadFromPlan,
  planGithubReview,
  reviewIdMarker,
  unreviewedFileCount,
  type ConfiguredRepoRef,
  type GithubReviewPayload,
  type GithubReviewPlan,
  type UnplacedFinding,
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

/** Applied when a completed review reported at least one finding (any severity). */
export const ORP_REVIEW_PENDING_LABEL = "orp-review:pending";
/** Applied when a completed review reported no findings. */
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

type InlineEntry = GithubReviewPlan["inline"][number];

export function createGithubReviewPoster(opts: {
  token: string;
  fetchImpl?: typeof fetch;
  /** Minimum severity required for orp-review:pending (default `medium`). Does not affect which findings are posted inline. */
  minActionableSeverity?: FindingSeverity;
  /**
   * Configured repos (REPOS_JSON). Findings tagged with a repo id or role (e.g. `be`,
   * `frontend`) that resolves to the PR's repository are placed inline like untagged ones.
   */
  repos?: readonly ConfiguredRepoRef[];
}): GithubReviewPoster {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const minActionableSeverity =
    opts.minActionableSeverity ?? DEFAULT_MIN_ACTIONABLE_SEVERITY;

  let cachedLogin: Promise<string | undefined> | null = null;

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

      if (result.status === "completed" && result.metadata?.skipReason) {
        // Intentionally skipped before any Claude call (e.g. a docs-only Brain PR):
        // a clean skip, like a webhook-ignored PR. No review, no label.
        return { status: "skipped", ...base, label: null };
      }

      if (result.status !== "completed") {
        // Failed reviews: post the failure COMMENT review, never label.
        const posted = await postCommentReview(details, result);
        return { ...posted, label: null };
      }

      if (!hasFindings(result) && unreviewedFileCount(result) > 0) {
        // No findings, but part of the PR was not reviewed (clusters timed out or
        // failed): not a clean result. Post a short COMMENT review and mark pending.
        const posted = await postCommentReview(details, result);
        await applyLabelState(target, ORP_REVIEW_PENDING_LABEL);
        return { ...posted, label: ORP_REVIEW_PENDING_LABEL };
      }

      if (!hasFindings(result)) {
        // Clean review: no GitHub review is posted; mark completed.
        await applyLabelState(target, ORP_REVIEW_COMPLETED_LABEL);
        return { status: "skipped", ...base, label: ORP_REVIEW_COMPLETED_LABEL };
      }

      // Any findings, including minor-only (low/info) reviews, are posted
      // inline as REQUEST_CHANGES and mark the PR pending.
      const posted = await postCommentReview(details, result);
      await applyLabelState(target, ORP_REVIEW_PENDING_LABEL);
      return { ...posted, label: ORP_REVIEW_PENDING_LABEL };
    },
  };

  type Details = Awaited<ReturnType<typeof fetchGithubPullDetails>>;

  function reviewsUrl(details: Details): string {
    return `https://api.github.com/repos/${details.owner}/${details.repo}/pulls/${details.number}/reviews`;
  }

  async function postPayload(
    details: Details,
    payload: GithubReviewPayload | Record<string, unknown>,
  ): Promise<Response> {
    return fetchImpl(reviewsUrl(details), {
      method: "POST",
      headers: {
        ...githubHeaders(opts.token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  }

  /**
   * Probe whether GitHub accepts a set of inline comments without publishing
   * anything: create a PENDING review (no `event`), then delete it. Pending
   * reviews are visible only to their author and are never submitted.
   * Returns true when accepted, false on 422.
   */
  async function probeInline(
    details: Details,
    entries: InlineEntry[],
  ): Promise<boolean> {
    const res = await postPayload(details, {
      commit_id: details.headSha,
      comments: entries.map((e) => e.comment),
    });
    if (res.status === 422) {
      return false;
    }
    if (!res.ok) {
      throw new GithubDeliveryError(
        `probe pending review failed with status ${res.status}`,
      );
    }
    const created = (await res.json()) as { id?: number };
    if (typeof created.id === "number") {
      const del = await fetchImpl(`${reviewsUrl(details)}/${created.id}`, {
        method: "DELETE",
        headers: githubHeaders(opts.token),
      });
      if (!del.ok) {
        throw new GithubDeliveryError(
          `delete pending probe review failed with status ${del.status}`,
        );
      }
    }
    return true;
  }

  /**
   * Find the inline comments GitHub rejects. Comments are assumed to be
   * accepted or rejected independently, so a rejected group is split in half
   * until single comments are isolated. Accepted groups are kept whole.
   */
  async function splitRejected(
    details: Details,
    entries: InlineEntry[],
  ): Promise<{ kept: InlineEntry[]; rejected: InlineEntry[] }> {
    if (entries.length === 0) {
      return { kept: [], rejected: [] };
    }
    if (await probeInline(details, entries)) {
      return { kept: entries, rejected: [] };
    }
    if (entries.length === 1) {
      return { kept: [], rejected: entries };
    }
    const mid = Math.ceil(entries.length / 2);
    const left = await splitRejected(details, entries.slice(0, mid));
    const right = await splitRejected(details, entries.slice(mid));
    return {
      kept: [...left.kept, ...right.kept],
      rejected: [...left.rejected, ...right.rejected],
    };
  }


  function parseJson(text: string): { html_url?: string } {
    try {
      return JSON.parse(text) as { html_url?: string };
    } catch {
      return {};
    }
  }


  /** Login of the account that owns the token (GET /user), cached per poster. */
  function tokenLogin(): Promise<string | undefined> {
    cachedLogin ??= (async () => {
      try {
        const res = await fetchImpl("https://api.github.com/user", {
          headers: githubHeaders(opts.token),
        });
        if (!res.ok) {
          return undefined;
        }
        const json = (await res.json()) as { login?: string };
        return typeof json.login === "string" ? json.login : undefined;
      } catch {
        return undefined;
      }
    })();
    return cachedLogin;
  }

  /**
   * Completed reviews with findings request changes, unless the PR author is
   * the token user (GitHub rejects REQUEST_CHANGES on one's own PR).
   */
  async function reviewEventFor(
    details: Details,
  ): Promise<GithubReviewPayload["event"]> {
    if (!details.author) {
      return "REQUEST_CHANGES";
    }
    const login = await tokenLogin();
    if (login && login.toLowerCase() === details.author.toLowerCase()) {
      return "COMMENT";
    }
    return "REQUEST_CHANGES";
  }

  /** True when a 422 is GitHub refusing REQUEST_CHANGES on the reviewer's own PR. */
  async function isOwnPullRequest(
    details: Details,
    rejection: string,
  ): Promise<boolean> {
    if (/own pull request/i.test(rejection)) {
      return true;
    }
    if (!details.author) {
      return false;
    }
    const login = await tokenLogin();
    return !!login && login.toLowerCase() === details.author.toLowerCase();
  }

  async function postCommentReview(
    details: Details,
    result: ReviewResult,
  ): Promise<GithubReviewPostResult> {
    const listRes = await fetchImpl(reviewsUrl(details), {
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

    const isCompletedWithFindings =
      result.status === "completed" && hasFindings(result);
    const plan = isCompletedWithFindings
      ? planGithubReview(result, details, { repos: opts.repos })
      : null;
    let payload: GithubReviewPayload = plan
      ? payloadFromPlan(plan)
      : buildGithubReviewPayload(result, details, {
          minActionableSeverity,
          repos: opts.repos,
        });
    if (plan) {
      payload = { ...payload, event: await reviewEventFor(details) };
    }
    let postRes = await postPayload(details, payload);
    if (
      !postRes.ok &&
      postRes.status === 422 &&
      payload.event === "REQUEST_CHANGES" &&
      (await isOwnPullRequest(details, await postRes.text().catch(() => "")))
    ) {
      // GitHub does not allow REQUEST_CHANGES on one's own pull request.
      // Post the same review, inline comments included, as COMMENT.
      payload = { ...payload, event: "COMMENT" };
      postRes = await postPayload(details, payload);
    }
    if (postRes.ok) {
      return createdResult(details, parseJson(await postRes.text()));
    }
    if (!(postRes.status === 422 && plan && plan.inline.length > 0)) {
      throw new GithubDeliveryError(
        `create review failed with status ${postRes.status}`,
      );
    }

    // GitHub rejects the whole review when one inline comment cannot be
    // placed (e.g. a line outside the diff). Isolate the rejected comments
    // with pending probe reviews so the others stay inline, and list the
    // rejected ones in the body.
    let kept: InlineEntry[];
    let rejected: InlineEntry[];
    try {
      ({ kept, rejected } = await splitRejected(details, plan.inline));
    } catch {
      kept = [];
      rejected = plan.inline;
    }
    if (rejected.length === 0) {
      // Every comment was accepted on its own; the 422 had another cause.
      kept = [];
      rejected = plan.inline;
    }
    const rejectedUnplaced: UnplacedFinding[] = rejected.map((e) => ({
      finding: e.finding,
      reason: "GitHub rejected the inline placement",
    }));

    const attempts: GithubReviewPayload[] = [
      {
        ...payloadFromPlan(plan, kept, [...plan.unplaced, ...rejectedUnplaced]),
        event: payload.event,
      },
    ];
    if (kept.length > 0) {
      // Last resort: publish the review without inline comments.
      attempts.push({
        ...payloadFromPlan(plan, [], [
          ...plan.unplaced,
          ...plan.inline.map((e) => ({
            finding: e.finding,
            reason: "GitHub rejected the inline placement" as const,
          })),
        ]),
        event: payload.event,
      });
    }
    let lastStatus = postRes.status;
    for (const attempt of attempts) {
      const res = await postPayload(details, attempt);
      if (res.ok) {
        return createdResult(details, parseJson(await res.text()));
      }
      lastStatus = res.status;
      if (res.status !== 422) {
        break;
      }
    }
    throw new GithubDeliveryError(
      `create review failed with status ${postRes.status} (retry after isolating rejected inline comments: ${lastStatus})`,
    );
  }

  function createdResult(
    details: Details,
    created: { html_url?: string },
  ): GithubReviewPostResult {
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
