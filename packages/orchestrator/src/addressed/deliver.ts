import { fetchAllPages, githubHeaders, type GithubApiOpts } from "../github-pr.js";
import { withOrPrefix } from "../github-review-markdown.js";
import {
  GithubDeliveryError,
  ORP_REVIEW_COMPLETED_LABEL,
  ORP_REVIEW_PENDING_LABEL,
} from "../github-review.js";
import { parsePrUrl } from "../review.js";
import type { AddressedOutcome } from "./check.js";
import { ADDRESSED_MARKER_PREFIX } from "./comments.js";
import {
  addPrLabel,
  AGENT_REVIEW_ADDRESSED_LABEL,
  AGENT_REVIEW_APPROVED_LABEL,
  GB_REVIEW_PENDING_LABEL,
  removePrLabel,
} from "./labels.js";
import type { OpenItem } from "./verdicts.js";

const MAX_LISTED = 100;
const MAX_REASON_CHARS = 300;
/** Begins every "could not check" result, and tells it apart from a verdict already posted. */
const UNCHECKED_HEADLINE = withOrPrefix("Could not check whether the comments were addressed.");

export class AddressedDeliveryError extends GithubDeliveryError {
  constructor(
    message: string,
    /** True when the review is on the PR, from this call or an earlier one. */
    readonly reviewPosted: boolean,
  ) {
    super(message);
    this.name = "AddressedDeliveryError";
  }
}

function marker(reviewId: string): string {
  return `${ADDRESSED_MARKER_PREFIX}${reviewId} -->`;
}

/** Untrusted text on one line, unable to mention anyone or open an HTML tag or comment. */
function inert(text: string): string {
  return text.replace(/\s+/g, " ").replace(/[@<]/g, "$&\u200B");
}

function openLine({ comment, reason }: OpenItem): string {
  const where = comment.path
    ? `${comment.path}${comment.line === undefined ? "" : `:${comment.line}`}`
    : "Comment";
  const text = inert(where).replace(/[\\`*_[\]]/g, "\\$&");
  const short =
    reason.length > MAX_REASON_CHARS ? `${reason.slice(0, MAX_REASON_CHARS)}…` : reason;
  return `- [${text}](${comment.url}) (${inert(comment.author)}): ${inert(short)}`;
}

function summary(outcome: AddressedOutcome): string[] {
  if (outcome.kind === "unchecked") {
    return [
      `${UNCHECKED_HEADLINE} ${outcome.reason}`,
      "",
      `Add the \`${AGENT_REVIEW_ADDRESSED_LABEL}\` label again to retry.`,
    ];
  }
  const { checked } = outcome;
  if (outcome.kind === "approved") {
    return [
      withOrPrefix(
        checked === 1 ? "The 1 comment is addressed." : `All ${checked} comments are addressed.`,
      ),
    ];
  }
  const count = outcome.open.length;
  const noun = checked === 1 ? "comment" : "comments";
  return [
    withOrPrefix(
      `${count} of ${checked} ${noun} still ${count === 1 ? "needs" : "need"} attention:`,
    ),
    "",
    ...outcome.open.slice(0, MAX_LISTED).map(openLine),
    ...(count > MAX_LISTED ? [`- and ${count - MAX_LISTED} more`] : []),
    "",
    `Fix or reply to these, then add the \`${AGENT_REVIEW_ADDRESSED_LABEL}\` label again.`,
  ];
}

export function renderAddressedBody(reviewId: string, outcome: AddressedOutcome): string {
  return [marker(reviewId), "", ...summary(outcome)].join("\n");
}

/**
 * Posts the review unless an earlier call already did. False when the outcome is
 * `unchecked` but a verdict is already posted, which must then stand.
 */
async function postReviewOnce(
  prUrl: string,
  reviewId: string,
  outcome: AddressedOutcome,
  opts: GithubApiOpts,
): Promise<boolean> {
  const { owner, repo, number } = parsePrUrl(prUrl);
  const url = `https://api.github.com/repos/${owner}/${repo}/pulls/${number}/reviews`;

  const existing = await fetchAllPages<{ body?: string | null }>(`${url}?per_page=100`, opts);
  const own = marker(reviewId);
  const posted = existing.flatMap((r) => (r.body?.startsWith(own) ? [r.body] : []));
  if (posted.length > 0) {
    // The response to an earlier verdict can be lost, leaving the caller to report `unchecked`.
    return (
      outcome.kind !== "unchecked" ||
      posted.every((b) => b.slice(own.length).trimStart().startsWith(UNCHECKED_HEADLINE))
    );
  }

  const body = renderAddressedBody(reviewId, outcome);
  const post = (event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT") =>
    (opts.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { ...githubHeaders(opts.token), "Content-Type": "application/json" },
      body: JSON.stringify({
        event,
        // The verdicts only hold for the commit that was checked.
        ...(outcome.kind === "unchecked" ? {} : { commit_id: outcome.headSha }),
        body,
      }),
    });

  const event = {
    approved: "APPROVE",
    open: "REQUEST_CHANGES",
    unchecked: "COMMENT",
  } as const;
  let res = await post(event[outcome.kind]);
  // GitHub refuses APPROVE and REQUEST_CHANGES on one's own pull request.
  if (res.status === 422 && /own pull request/i.test(await res.text())) {
    res = await post("COMMENT");
  }
  if (!res.ok) {
    throw new GithubDeliveryError(`create review failed with status ${res.status}`);
  }
  return true;
}

/**
 * Posts the outcome as a review, then sets the labels. Safe to call again with
 * the same `reviewId`: `unchecked` after a posted verdict changes nothing.
 */
export async function deliverAddressedOutcome(
  input: { prUrl: string; reviewId: string; outcome: AddressedOutcome },
  opts: GithubApiOpts,
): Promise<void> {
  const { prUrl, reviewId, outcome } = input;
  let reviewPosted = false;
  try {
    const applies = await postReviewOnce(prUrl, reviewId, outcome, opts);
    reviewPosted = true;
    if (!applies) {
      return;
    }
    if (outcome.kind === "approved") {
      await addPrLabel(prUrl, AGENT_REVIEW_APPROVED_LABEL, opts);
      await removePrLabel(prUrl, ORP_REVIEW_PENDING_LABEL, opts);
      await removePrLabel(prUrl, GB_REVIEW_PENDING_LABEL, opts);
    } else {
      await addPrLabel(prUrl, ORP_REVIEW_PENDING_LABEL, opts);
      await removePrLabel(prUrl, AGENT_REVIEW_APPROVED_LABEL, opts);
      await removePrLabel(prUrl, ORP_REVIEW_COMPLETED_LABEL, opts);
      await removePrLabel(prUrl, AGENT_REVIEW_ADDRESSED_LABEL, opts);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new AddressedDeliveryError(
      message.replace(/^github_delivery_failed: /, ""),
      reviewPosted,
    );
  }
}
