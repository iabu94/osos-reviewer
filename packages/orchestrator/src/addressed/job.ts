import type { ReviewResult } from "@osos-reviewer/shared";
import type { ReviewLogger } from "../log.js";
import { backoffMs } from "../worker.js";
import type { AddressedOutcome } from "./check.js";
import { AddressedDeliveryError } from "./deliver.js";

export type AddressedReviewJob = {
  clearLabels(prUrl: string): Promise<void>; // logs a warning instead of throwing
  run(request: Request & { isCurrent: IsCurrent }): Promise<ReviewResult>; // never throws
};

type Request = { prUrl: string; reviewId: string };
/** False once a newer re-check of the same PR was requested; this one must then stay silent. */
type IsCurrent = () => boolean;

const CHECK_FAILED: AddressedOutcome = {
  kind: "unchecked",
  code: "check_failed",
  reason: "The check failed.",
  retryable: false,
};

const NOT_POSTED: AddressedOutcome = {
  kind: "unchecked",
  code: "github_delivery_failed",
  reason: "The result could not be posted.",
  retryable: false,
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toResult(reviewId: string, outcome: AddressedOutcome): ReviewResult {
  if (outcome.kind === "unchecked") {
    return {
      reviewId,
      status: "failed",
      error: { code: outcome.code, message: outcome.reason },
    };
  }
  const summary =
    outcome.kind === "approved"
      ? `All ${outcome.checked} checked comments are addressed.`
      : `${outcome.open.length} of ${outcome.checked} checked comments still open.`;
  return { reviewId, status: "completed", report: { summary, findings: [] } };
}

function supersededResult(reviewId: string): ReviewResult {
  return {
    reviewId,
    status: "failed",
    error: { code: "superseded", message: "A newer re-check of this PR replaced this one." },
  };
}

/** Retries the check and the delivery separately, so a delivery failure never re-runs Claude. */
export function createAddressedReviewJob(deps: {
  check: (request: Request) => Promise<AddressedOutcome>;
  deliver: (input: Request & { outcome: AddressedOutcome }) => Promise<void>;
  clearLabels: (prUrl: string) => Promise<void>;
  retryMax: number;
  logger: ReviewLogger;
  sleep?: (ms: number) => Promise<void>;
}): AddressedReviewJob {
  const { logger, retryMax } = deps;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const check = async (request: Request): Promise<AddressedOutcome> => {
    try {
      return await deps.check(request);
    } catch (err) {
      logger.error("addressed check failed", {
        reviewId: request.reviewId,
        err: errorMessage(err),
      });
      return CHECK_FAILED;
    }
  };

  const deliver = async (
    request: Request,
    outcome: AddressedOutcome,
    isCurrent: IsCurrent,
  ): Promise<ReviewResult> => {
    const { reviewId } = request;
    let reviewPosted = false;
    let message = "";
    for (let attempt = 0; attempt <= retryMax; attempt++) {
      if (attempt > 0) {
        await sleep(backoffMs(attempt - 1));
      }
      if (!isCurrent()) {
        return supersededResult(reviewId);
      }
      try {
        await deps.deliver({ ...request, outcome });
        return toResult(reviewId, outcome);
      } catch (err) {
        // Sticky: a later call can fail before it finds the review an earlier one posted.
        reviewPosted ||= err instanceof AddressedDeliveryError && err.reviewPosted;
        message = errorMessage(err);
        logger.error("addressed delivery failed", { reviewId, err: message });
      }
    }
    if (!isCurrent()) {
      return supersededResult(reviewId);
    }
    if (!reviewPosted) {
      try {
        await deps.deliver({ ...request, outcome: NOT_POSTED });
      } catch (err) {
        logger.error("could not post that the check failed", {
          reviewId,
          err: errorMessage(err),
        });
      }
    }
    return {
      reviewId,
      status: "failed",
      error: { code: "github_delivery_failed", message },
    };
  };

  return {
    async clearLabels(prUrl) {
      try {
        await deps.clearLabels(prUrl);
      } catch (err) {
        logger.warn("could not clear labels before the re-check", {
          prUrl,
          err: errorMessage(err),
        });
      }
    },

    async run({ isCurrent, ...request }) {
      if (!isCurrent()) {
        return supersededResult(request.reviewId);
      }
      let outcome = await check(request);
      for (
        let attempt = 0;
        attempt < retryMax && outcome.kind === "unchecked" && outcome.retryable;
        attempt++
      ) {
        await sleep(backoffMs(attempt));
        if (!isCurrent()) {
          return supersededResult(request.reviewId);
        }
        outcome = await check(request);
      }
      return deliver(request, outcome, isCurrent);
    },
  };
}
