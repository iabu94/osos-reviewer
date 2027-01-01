import { randomUUID } from "node:crypto";
import {
  claimReview,
  createPool,
  markReviewFinished,
  markReviewRunning,
} from "@osos-reviewer/db";

type ReviewDbPool = ReturnType<typeof createPool>;
import { buildReviewAdaptiveCard } from "@osos-reviewer/teams";
import type { AppConfig, ReviewResult, TeamsConversationRef } from "@osos-reviewer/shared";
import type { TeamsMessenger } from "@osos-reviewer/teams";
import type { AddressedReviewJob } from "./addressed/job.js";
import { fetchGithubPullDetails } from "./github-pr.js";
import type {
  GithubReviewPoster,
  GithubReviewPostResult,
} from "./github-review.js";
import type { ReviewLogger } from "./log.js";
import { createLogger } from "./log.js";
import type { ReviewDeps } from "./review.js";
import { runReview } from "./review.js";

const RETRYABLE_CODES = new Set([
  "claude_timeout",
  "db_unhealthy",
  "teams_delivery_failed",
  "github_delivery_failed",
]);

const DELIVERY_CODES = new Set(["teams_delivery_failed", "github_delivery_failed"]);

/**
 * A failed clustered review already retried each cluster, so re-running the whole
 * review would just repeat the expensive work; only delivery failures retry then.
 */
function isRetryable(result: ReviewResult): boolean {
  const code = result.error?.code;
  if (!code || !RETRYABLE_CODES.has(code)) return false;
  if (result.metadata?.largeReview && !DELIVERY_CODES.has(code)) return false;
  return true;
}

const TERMINAL_DUPLICATE_STATUSES = new Set([
  "accepted",
  "running",
  "completed",
  "failed",
]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function backoffMs(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, 5000);
}

class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(max: number) {
    this.available = max;
  }

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    this.available--;
  }

  release(): void {
    this.available++;
    const next = this.waiters.shift();
    if (next) {
      next();
    }
  }
}

export type ReviewWorkerDeps = {
  pool: ReviewDbPool;
  config: AppConfig;
  messenger: TeamsMessenger;
  runReview: typeof runReview;
  buildReviewDeps: (prUrl: string) => Promise<ReviewDeps>;
  githubReviewPoster?: GithubReviewPoster | null;
  /** Runs `addressed` jobs; they are rejected without it. */
  addressedJob?: AddressedReviewJob;
  logger?: ReviewLogger;
  maxConcurrent?: number;
  retryMax?: number;
};

export type ReviewTriggerSource = "teams" | "github";

/** "addressed" only checks that the comments on a PR were addressed. */
export type ReviewKind = "full" | "addressed";

export type EnqueueInput = {
  prUrl: string;
  idempotencyKey: string;
  /** Null/omitted for reviews triggered without a Teams conversation (GitHub webhook). */
  teamsConversationRef?: TeamsConversationRef | null;
  reviewId?: string;
  /** Defaults to "teams" when a conversation ref is given, otherwise "github". */
  source?: ReviewTriggerSource;
  /** Defaults to "full". */
  kind?: ReviewKind;
};

export type ReviewWorker = {
  enqueue: (
    input: EnqueueInput,
  ) => Promise<{ reviewId: string; duplicated: boolean }>;
  drain: () => Promise<void>;
};

export function createReviewWorker(deps: ReviewWorkerDeps): ReviewWorker {
  const maxConcurrent = deps.maxConcurrent ?? deps.config.maxConcurrentReviews;
  const retryMax = deps.retryMax ?? deps.config.reviewRetryMax;
  const logger = deps.logger ?? createLogger();
  const semaphore = new Semaphore(maxConcurrent);
  const inFlight = new Set<Promise<void>>();
  /** Newest addressed reviewId per lower-cased PR URL, while that job is in flight. */
  const newestAddressed = new Map<string, string>();

  const terminalizeUnexpectedError = async (
    reviewId: string,
    err: unknown,
  ): Promise<void> => {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("review job failed", { reviewId, err: message });
    try {
      await markReviewFinished(deps.pool, reviewId, {
        reviewId,
        status: "failed",
        error: { code: "worker_error", message },
      });
    } catch (finishErr) {
      const finishMessage =
        finishErr instanceof Error ? finishErr.message : String(finishErr);
      logger.error("could not mark review finished after worker error", {
        reviewId,
        err: finishMessage,
      });
    }
  };

  /** Runs the full review with its retries, posting to GitHub and Teams. */
  const runFullReview = async (
    reviewId: string,
    prUrl: string,
    teamsConversationRef: TeamsConversationRef | null,
    source: ReviewTriggerSource,
  ): Promise<ReviewResult> => {
    const replyToTeams = source !== "github" && teamsConversationRef != null;
    let last: ReviewResult | undefined;
    let githubDelivered = false;
    let githubPost: GithubReviewPostResult | undefined;
    for (let attempt = 0; attempt <= retryMax; attempt++) {
      await markReviewRunning(deps.pool, reviewId);
      last = await deps.runReview(
        { prUrl, reviewId, teamsConversationRef: teamsConversationRef ?? undefined },
        await deps.buildReviewDeps(prUrl),
      );

      const retryableReviewFailure =
        last.status === "failed" && isRetryable(last) && attempt < retryMax;
      const shouldPostGithub =
        deps.config.githubReviewDelivery &&
        deps.githubReviewPoster &&
        !githubDelivered &&
        !retryableReviewFailure;

      if (shouldPostGithub) {
        try {
          logger.info("github review sending", {
            reviewId,
            status: last.status,
          });
          githubPost = await deps.githubReviewPoster!.postReview({
            prUrl,
            result: last,
          });
          githubDelivered = true;
          logger.info("github review sent", { reviewId });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.error("github review failed", { reviewId, err: message });
          last = {
            ...last,
            status: "failed",
            error: { code: "github_delivery_failed", message },
          };
        }
      }

      if (
        replyToTeams &&
        (last.status !== "failed" || last.error?.code !== "github_delivery_failed")
      ) {
        try {
          if (!githubPost && deps.config.githubToken) {
            try {
              const details = await fetchGithubPullDetails(prUrl, {
                token: deps.config.githubToken,
              });
              githubPost = {
                status: "skipped",
                title: details.title,
                headSha: details.headSha,
              };
            } catch (err) {
              const message =
                err instanceof Error ? err.message : String(err);
              logger.warn("teams card metadata fetch failed", {
                reviewId,
                err: message,
              });
            }
          }
          logger.info("teams reply sending", {
            reviewId,
            status: last.status,
          });
          await deps.messenger.reply(
            teamsConversationRef!,
            buildReviewAdaptiveCard(last, {
              prUrl,
              prTitle: githubPost?.title || undefined,
              headSha:
                githubPost?.headSha ?? last.metadata?.primaryHeadSha,
              openUrl: githubPost?.htmlUrl ?? prUrl,
            }),
          );
          logger.info("teams reply sent", { reviewId });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.error("teams reply failed", { reviewId, err: message });
          last = {
            ...last,
            status: "failed",
            error: { code: "teams_delivery_failed", message },
          };
        }
      }

      if (last.status === "completed") {
        break;
      }
      if (!isRetryable(last)) {
        break;
      }
      if (attempt < retryMax) {
        await sleep(backoffMs(attempt));
      }
    }
    return last!;
  };

  const runJob = async (
    reviewId: string,
    prUrl: string,
    teamsConversationRef: TeamsConversationRef | null,
    source: ReviewTriggerSource,
    addressedJob: AddressedReviewJob | undefined,
  ) => {
    // Before waiting for a slot, so stale labels do not stay on the PR while queued.
    await addressedJob?.clearLabels(prUrl);
    await semaphore.acquire();
    const kind: ReviewKind = addressedJob ? "addressed" : "full";
    logger.info("review started", { reviewId, prUrl, source, kind });
    try {
      let last: ReviewResult;
      if (addressedJob) {
        // Old labels are already gone, so the check must run even if this fails.
        await markReviewRunning(deps.pool, reviewId).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          logger.error("could not mark review running", { reviewId, err: message });
        });
        last = await addressedJob.run({
          prUrl,
          reviewId,
          isCurrent: () => newestAddressed.get(prUrl.toLowerCase()) === reviewId,
        });
      } else {
        last = await runFullReview(reviewId, prUrl, teamsConversationRef, source);
      }
      await markReviewFinished(deps.pool, reviewId, last);
      const finishFields = {
        reviewId,
        status: last.status,
        ...(last.error?.code ? { errorCode: last.error.code } : {}),
      };
      if (last.status === "completed") {
        logger.info("review finished", finishFields);
      } else {
        logger.error("review finished", finishFields);
      }
    } catch (err) {
      await terminalizeUnexpectedError(reviewId, err);
    } finally {
      semaphore.release();
    }
  };

  const schedule = (
    reviewId: string,
    prUrl: string,
    teamsConversationRef: TeamsConversationRef | null,
    source: ReviewTriggerSource,
    addressedJob: AddressedReviewJob | undefined,
  ) => {
    const prKey = prUrl.toLowerCase();
    if (addressedJob) {
      newestAddressed.set(prKey, reviewId);
    }
    const job = runJob(reviewId, prUrl, teamsConversationRef, source, addressedJob)
      .catch((err: unknown) => {
        // runJob already terminalizes its own errors; this guards the process
        // against anything thrown outside that handling (unattended operation).
        const message = err instanceof Error ? err.message : String(err);
        logger.error("review job crashed", { reviewId, err: message });
      })
      .finally(() => {
        inFlight.delete(job);
        if (newestAddressed.get(prKey) === reviewId) {
          newestAddressed.delete(prKey);
        }
      });
    inFlight.add(job);
  };

  return {
    async enqueue(input) {
      const addressedJob = input.kind === "addressed" ? deps.addressedJob : undefined;
      if (input.kind === "addressed" && !addressedJob) {
        throw new Error("addressed re-review is not configured");
      }
      const reviewId =
        input.reviewId ?? randomUUID().replace(/-/g, "");
      const claimed = await claimReview(deps.pool, {
        reviewId,
        idempotencyKey: input.idempotencyKey,
        prUrl: input.prUrl,
        teamsConversationRef: input.teamsConversationRef ?? null,
      });

      if (
        claimed.kind === "existing" &&
        TERMINAL_DUPLICATE_STATUSES.has(claimed.status)
      ) {
        return { reviewId: claimed.reviewId, duplicated: true };
      }

      const effectiveReviewId =
        claimed.kind === "existing" ? claimed.reviewId : claimed.reviewId;
      const source =
        input.source ?? (input.teamsConversationRef ? "teams" : "github");
      schedule(
        effectiveReviewId,
        input.prUrl,
        input.teamsConversationRef ?? null,
        source,
        addressedJob,
      );
      return { reviewId: effectiveReviewId, duplicated: false };
    },

    async drain() {
      await Promise.all([...inFlight]);
    },
  };
}