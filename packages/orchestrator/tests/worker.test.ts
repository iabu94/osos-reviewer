import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimReview,
  createPool,
  ensureDatabase,
  getReviewByIdempotencyKey,
  markReviewFinished,
  markReviewRunning,
  migrate,
  resolveTestDatabaseUrl,
} from "@osos-reviewer/db";
import { NO_FINDINGS_SUMMARY, type AppConfig, type TeamsConversationRef } from "@osos-reviewer/shared";
import { createFakeTeamsMessenger } from "@osos-reviewer/teams";
import type { Pool } from "pg";
import { GithubDeliveryError } from "../src/github-review.js";
import type { GithubReviewPoster } from "../src/github-review.js";
import { createReviewWorker } from "../src/worker.js";
import { createAddressedReviewJob, type AddressedReviewJob } from "../src/addressed/job.js";
import type { ReviewDeps } from "../src/review.js";

const url = resolveTestDatabaseUrl();
const describeDb = url ? describe : describe.skip;

const teamsConversationRef: TeamsConversationRef = {
  serviceUrl: "https://smba.trafficmanager.net/amer/",
  conversationId: "conv-1",
  activityId: "act-1",
};

const fakeDeps = {
  config: {} as AppConfig,
  claudeCliPath: "",
  mcpServerCommand: "",
  mcpServerArgs: [],
  getPrBranches: async () => ({
    primaryBranch: "feature/X-1",
    targetBranch: "main",
    headRef: "feature/X-1",
  }),
  listRemoteBranches: async () => ["main"],
} satisfies ReviewDeps;

const prUrl = "https://github.com/acme/be/pull/1";

function baseConfig(): AppConfig {
  return {
    databaseUrl: url ?? "postgres://localhost/test",
    worktreeRoot: "/tmp",
    claudeCliPath: "",
    knowledgeBasePath: "",
    embedding: { provider: "fake", model: "fake", dimensions: 768 },
    ticketPattern: /X-\d+/,
    repos: [],
    companionFallbackBranch: "main",
    reviewTimeoutMs: 1,
    teams: {
      webhookSecret: "s",
      replyFlowUrl: "",
      botAppId: "id",
      botPassword: "pw",
      port: 3978,
    },
    githubReviewDelivery: false,
    maxConcurrentReviews: 2,
    reviewRetryMax: 0,
    largeReview: {
      singlePassMaxChars: 30000,
      singlePassMaxFiles: 25,
      clusterMaxChars: 40000,
      clusterConcurrency: 2,
      totalTimeoutMs: 900000,
      maxClusters: 20,
    },
  };
}

function trackingPoster(
  order: string[],
  impl?: GithubReviewPoster["postReview"],
): GithubReviewPoster {
  return {
    async postReview(input) {
      order.push("github");
      if (impl) {
        return impl(input);
      }
      return { status: "created" };
    },
  };
}

describeDb("createReviewWorker", () => {
  let pool: Pool;

  beforeAll(async () => {
    await ensureDatabase(url!);
    pool = createPool(url!);
    await migrate(pool);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE TABLE reviews");
    vi.useRealTimers();
  });

  afterAll(async () => {
    await pool.end();
  });

  it("duplicate enqueue does not runReview twice", async () => {
    let runs = 0;
    const messenger = createFakeTeamsMessenger();
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), maxConcurrentReviews: 1, reviewRetryMax: 0 },
      messenger,
      runReview: async (req) => {
        runs++;
        return {
          reviewId: req.reviewId,
          status: "completed",
          report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
        };
      },
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 0,
    });
    const a = await worker.enqueue({
      prUrl,
      idempotencyKey: "k1",
      teamsConversationRef,
    });
    const b = await worker.enqueue({
      prUrl,
      idempotencyKey: "k1",
      teamsConversationRef,
    });
    await worker.drain();
    expect(a.duplicated).toBe(false);
    expect(b.duplicated).toBe(true);
    expect(a.reviewId).toBe(b.reviewId);
    expect(runs).toBe(1);
    expect(messenger.sent).toHaveLength(1);
  });

  it("maxConcurrentReviews=1 serializes two jobs", async () => {
    let active = 0;
    let maxActive = 0;
    const gate1 = deferred<void>();
    const gate2 = deferred<void>();
    let job = 0;

    const messenger = createFakeTeamsMessenger();
    const worker = createReviewWorker({
      pool,
      config: baseConfig(),
      messenger,
      runReview: async (req) => {
        job++;
        active++;
        maxActive = Math.max(maxActive, active);
        if (job === 1) {
          await gate1.promise;
        } else {
          await gate2.promise;
        }
        active--;
        return {
          reviewId: req.reviewId,
          status: "completed",
          report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
        };
      },
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 0,
    });

    const e1 = worker.enqueue({
      prUrl,
      idempotencyKey: "serial-1",
      teamsConversationRef,
      reviewId: randomUUID().replace(/-/g, ""),
    });
    const e2 = worker.enqueue({
      prUrl,
      idempotencyKey: "serial-2",
      teamsConversationRef,
      reviewId: randomUUID().replace(/-/g, ""),
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(maxActive).toBeLessThanOrEqual(1);
    gate1.resolve();
    await new Promise((r) => setTimeout(r, 50));
    gate2.resolve();
    await e1;
    await e2;
    await worker.drain();
    expect(maxActive).toBe(1);
  });

  it("retries teams_delivery_failed then succeeds", async () => {
    let reviewAttempts = 0;
    let replyAttempts = 0;
    const messenger = createFakeTeamsMessenger();
    const failingMessenger = {
      sent: messenger.sent,
      async reply(...args: Parameters<typeof messenger.reply>) {
        replyAttempts++;
        if (replyAttempts === 1) {
          throw new Error("delivery down");
        }
        return messenger.reply(...args);
      },
    };

    const worker = createReviewWorker({
      pool,
      config: baseConfig(),
      messenger: failingMessenger,
      runReview: async (req) => {
        reviewAttempts++;
        return {
          reviewId: req.reviewId,
          status: "completed",
          report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
        };
      },
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 1,
    });

    const reviewId = randomUUID().replace(/-/g, "");
    await worker.enqueue({
      prUrl,
      idempotencyKey: "retry-teams",
      teamsConversationRef,
      reviewId,
    });
    await worker.drain();

    expect(reviewAttempts).toBe(2);
    expect(replyAttempts).toBe(2);
    expect(messenger.sent).toHaveLength(1);
    const row = await getReviewByIdempotencyKey(pool, "retry-teams");
    expect(row?.attempt_count).toBe(2);
    expect(row?.status).toBe("completed");
  });

  it("duplicate on failed prior review does not reschedule", async () => {
    const priorReviewId = "existing-failed";
    await claimReview(pool, {
      reviewId: priorReviewId,
      idempotencyKey: "dup-failed",
      prUrl,
      teamsConversationRef,
    });
    await markReviewRunning(pool, priorReviewId);
    await markReviewFinished(pool, priorReviewId, {
      reviewId: priorReviewId,
      status: "failed",
      error: { code: "claude_timeout", message: "prior run" },
    });

    let runs = 0;
    const worker = createReviewWorker({
      pool,
      config: baseConfig(),
      messenger: createFakeTeamsMessenger(),
      runReview: async () => {
        runs++;
        return {
          reviewId: priorReviewId,
          status: "completed",
          report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
        };
      },
      buildReviewDeps: async () => fakeDeps,
    });
    const result = await worker.enqueue({
      prUrl,
      idempotencyKey: "dup-failed",
      teamsConversationRef,
    });
    await worker.drain();
    expect(result.duplicated).toBe(true);
    expect(result.reviewId).toBe(priorReviewId);
    expect(runs).toBe(0);
    const row = await getReviewByIdempotencyKey(pool, "dup-failed");
    expect(row?.status).toBe("failed");
  });

  it("duplicate on completed prior review does not reschedule", async () => {
    const priorReviewId = "existing-completed";
    await claimReview(pool, {
      reviewId: priorReviewId,
      idempotencyKey: "dup-completed",
      prUrl,
      teamsConversationRef,
    });
    await markReviewRunning(pool, priorReviewId);
    await markReviewFinished(pool, priorReviewId, {
      reviewId: priorReviewId,
      status: "completed",
      report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
    });

    let runs = 0;
    const worker = createReviewWorker({
      pool,
      config: baseConfig(),
      messenger: createFakeTeamsMessenger(),
      runReview: async () => {
        runs++;
        return {
          reviewId: priorReviewId,
          status: "completed",
          report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
        };
      },
      buildReviewDeps: async () => fakeDeps,
    });
    const result = await worker.enqueue({
      prUrl,
      idempotencyKey: "dup-completed",
      teamsConversationRef,
    });
    await worker.drain();
    expect(result.duplicated).toBe(true);
    expect(runs).toBe(0);
  });

  it("unexpected buildReviewDeps error terminalizes row without rejecting drain", async () => {
    const reviewId = randomUUID().replace(/-/g, "");
    const worker = createReviewWorker({
      pool,
      config: baseConfig(),
      messenger: createFakeTeamsMessenger(),
      runReview: async () => {
        throw new Error("runReview should not be reached");
      },
      buildReviewDeps: async () => {
        throw new Error("github unavailable");
      },
    });
    await worker.enqueue({
      prUrl,
      idempotencyKey: "worker-error",
      teamsConversationRef,
      reviewId,
    });
    await expect(worker.drain()).resolves.toBeUndefined();
    const row = await getReviewByIdempotencyKey(pool, "worker-error");
    expect(row?.status).toBe("failed");
    expect(row?.error_code).toBe("worker_error");
    expect(row?.error_message).toContain("github unavailable");
  });

  it("logs review start and completion", async () => {
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const reviewId = randomUUID().replace(/-/g, "");
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), reviewRetryMax: 0 },
      messenger: createFakeTeamsMessenger(),
      logger,
      runReview: async (req) => ({
        reviewId: req.reviewId,
        status: "completed",
        report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
      }),
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 0,
    });
    await worker.enqueue({
      prUrl,
      idempotencyKey: "log-complete",
      teamsConversationRef,
      reviewId,
    });
    await worker.drain();
    expect(logger.info).toHaveBeenCalledWith(
      "review started",
      expect.objectContaining({ reviewId, prUrl, kind: "full" }),
    );
    expect(logger.info).toHaveBeenCalledWith(
      "review finished",
      expect.objectContaining({ reviewId, status: "completed" }),
    );
    expect(logger.info).toHaveBeenCalledWith(
      "teams reply sent",
      expect.objectContaining({ reviewId }),
    );
  });

  it("posts GitHub before Teams on completed review", async () => {
    const order: string[] = [];
    const messenger = createFakeTeamsMessenger();
    const wrappingMessenger = {
      sent: messenger.sent,
      async reply(...args: Parameters<typeof messenger.reply>) {
        order.push("teams");
        return messenger.reply(...args);
      },
    };
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), githubReviewDelivery: true, reviewRetryMax: 0 },
      messenger: wrappingMessenger,
      githubReviewPoster: trackingPoster(order),
      runReview: async (req) => ({
        reviewId: req.reviewId,
        status: "completed",
        report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
      }),
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 0,
    });
    await worker.enqueue({
      prUrl,
      idempotencyKey: "gh-before-teams",
      teamsConversationRef,
      reviewId: randomUUID().replace(/-/g, ""),
    });
    await worker.drain();
    expect(order).toEqual(["github", "teams"]);
    expect(messenger.sent).toHaveLength(1);
  });

  it("skips GitHub when githubReviewDelivery false", async () => {
    let githubCalls = 0;
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), githubReviewDelivery: false, reviewRetryMax: 0 },
      messenger: createFakeTeamsMessenger(),
      githubReviewPoster: {
        async postReview() {
          githubCalls++;
          return { status: "created" };
        },
      },
      runReview: async (req) => ({
        reviewId: req.reviewId,
        status: "completed",
        report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
      }),
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 0,
    });
    await worker.enqueue({
      prUrl,
      idempotencyKey: "gh-disabled",
      teamsConversationRef,
      reviewId: randomUUID().replace(/-/g, ""),
    });
    await worker.drain();
    expect(githubCalls).toBe(0);
  });

  it("retries github_delivery_failed without double post after success", async () => {
    let githubCalls = 0;
    let replyAttempts = 0;
    const messenger = createFakeTeamsMessenger();
    const failingMessenger = {
      sent: messenger.sent,
      async reply(...args: Parameters<typeof messenger.reply>) {
        replyAttempts++;
        if (replyAttempts === 1) {
          throw new Error("delivery down");
        }
        return messenger.reply(...args);
      },
    };
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), githubReviewDelivery: true, reviewRetryMax: 1 },
      messenger: failingMessenger,
      githubReviewPoster: {
        async postReview() {
          githubCalls++;
          return { status: "created" };
        },
      },
      runReview: async (req) => ({
        reviewId: req.reviewId,
        status: "completed",
        report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
      }),
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 1,
    });
    await worker.enqueue({
      prUrl,
      idempotencyKey: "gh-once-teams-retry",
      teamsConversationRef,
      reviewId: randomUUID().replace(/-/g, ""),
    });
    await worker.drain();
    expect(githubCalls).toBe(1);
    expect(replyAttempts).toBe(2);
    expect(messenger.sent).toHaveLength(1);
  });

  it("does not post GitHub on retryable runReview failure until terminal", async () => {
    let githubCalls = 0;
    let reviewAttempts = 0;
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), githubReviewDelivery: true, reviewRetryMax: 1 },
      messenger: createFakeTeamsMessenger(),
      githubReviewPoster: {
        async postReview(input) {
          githubCalls++;
          expect(input.result.status).toBe("completed");
          return { status: "created" };
        },
      },
      runReview: async (req) => {
        reviewAttempts++;
        if (reviewAttempts === 1) {
          return {
            reviewId: req.reviewId,
            status: "failed",
            error: { code: "claude_timeout", message: "timeout" },
          };
        }
        return {
          reviewId: req.reviewId,
          status: "completed",
          report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
        };
      },
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 1,
    });
    await worker.enqueue({
      prUrl,
      idempotencyKey: "gh-after-retryable",
      teamsConversationRef,
      reviewId: randomUUID().replace(/-/g, ""),
    });
    await worker.drain();
    expect(reviewAttempts).toBe(2);
    expect(githubCalls).toBe(1);
  });

  it.each([
    { name: "does not retry a failed clustered review", largeReview: true, attempts: 1 },
    { name: "still retries a failed non-clustered review", largeReview: false, attempts: 2 },
  ])("$name (claude_timeout)", async ({ largeReview, attempts }) => {
    let reviewAttempts = 0;
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), reviewRetryMax: 1 },
      messenger: createFakeTeamsMessenger(),
      runReview: async (req) => {
        reviewAttempts++;
        return {
          reviewId: req.reviewId,
          status: "failed",
          error: { code: "claude_timeout", message: "timeout" },
          ...(largeReview
            ? {
                metadata: {
                  largeReview: { clusters: 3, reviewedClusters: 0, excludedFiles: 0, unreviewedFiles: 3 },
                } as never,
              }
            : {}),
        };
      },
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 1,
    });
    await worker.enqueue({
      prUrl,
      idempotencyKey: `lr-retry-${largeReview}`,
      teamsConversationRef,
      reviewId: randomUUID().replace(/-/g, ""),
    });
    await worker.drain();
    expect(reviewAttempts).toBe(attempts);
  });

  it("does not call Teams when GitHub fails on an attempt", async () => {
    const messenger = createFakeTeamsMessenger();
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), githubReviewDelivery: true, reviewRetryMax: 0 },
      messenger,
      githubReviewPoster: {
        async postReview() {
          throw new GithubDeliveryError("create review failed with status 500");
        },
      },
      runReview: async (req) => ({
        reviewId: req.reviewId,
        status: "completed",
        report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
      }),
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 0,
    });
    const reviewId = randomUUID().replace(/-/g, "");
    await worker.enqueue({
      prUrl,
      idempotencyKey: "gh-fail-no-teams",
      teamsConversationRef,
      reviewId,
    });
    await worker.drain();
    expect(messenger.sent).toHaveLength(0);
    const row = await getReviewByIdempotencyKey(pool, "gh-fail-no-teams");
    expect(row?.status).toBe("failed");
    expect(row?.error_code).toBe("github_delivery_failed");
  });

  it("logs review failure with error code", async () => {
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const reviewId = randomUUID().replace(/-/g, "");
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), reviewRetryMax: 0 },
      messenger: createFakeTeamsMessenger(),
      logger,
      runReview: async (req) => ({
        reviewId: req.reviewId,
        status: "failed",
        error: { code: "review_id_in_use", message: "dir exists" },
      }),
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 0,
    });
    await worker.enqueue({
      prUrl,
      idempotencyKey: "log-fail",
      teamsConversationRef,
      reviewId,
    });
    await worker.drain();
    expect(logger.info).toHaveBeenCalledWith(
      "review started",
      expect.objectContaining({ reviewId }),
    );
    expect(logger.error).toHaveBeenCalledWith(
      "review finished",
      expect.objectContaining({
        reviewId,
        status: "failed",
        errorCode: "review_id_in_use",
      }),
    );
  });

  it("GitHub-triggered review skips the Teams reply but delivers the GitHub review", async () => {
    const messenger = createFakeTeamsMessenger();
    const posted: string[] = [];
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), githubReviewDelivery: true, reviewRetryMax: 0 },
      messenger,
      githubReviewPoster: {
        async postReview(input) {
          posted.push(input.result.status);
          return { status: "created" };
        },
      },
      runReview: async (req) => {
        expect(req.teamsConversationRef).toBeUndefined();
        return {
          reviewId: req.reviewId,
          status: "completed",
          report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
        };
      },
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 0,
    });
    await worker.enqueue({
      prUrl,
      idempotencyKey: "github:pr@sha",
      teamsConversationRef: null,
      source: "github",
    });
    await worker.drain();
    expect(posted).toEqual(["completed"]);
    expect(messenger.sent).toHaveLength(0);
    const row = await getReviewByIdempotencyKey(pool, "github:pr@sha");
    expect(row?.status).toBe("completed");
    expect(row?.teams_conversation_ref).toBeNull();
  });

  it("GitHub-triggered failed review is recorded without a Teams reply", async () => {
    const messenger = createFakeTeamsMessenger();
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), githubReviewDelivery: true, reviewRetryMax: 0 },
      messenger,
      githubReviewPoster: {
        async postReview() {
          return { status: "created" };
        },
      },
      runReview: async (req) => ({
        reviewId: req.reviewId,
        status: "failed",
        error: { code: "claude_failed", message: "boom" },
      }),
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 0,
    });
    await worker.enqueue({
      prUrl,
      idempotencyKey: "github:pr@sha-fail",
      source: "github",
    });
    await worker.drain();
    expect(messenger.sent).toHaveLength(0);
    const row = await getReviewByIdempotencyKey(pool, "github:pr@sha-fail");
    expect(row?.status).toBe("failed");
  });

  it("GitHub duplicate delivery (same PR URL + head SHA) does not run twice", async () => {
    let runs = 0;
    const messenger = createFakeTeamsMessenger();
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), reviewRetryMax: 0 },
      messenger,
      runReview: async (req) => {
        runs++;
        return {
          reviewId: req.reviewId,
          status: "completed",
          report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
        };
      },
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 0,
    });
    const key = "github:https://github.com/acme/be/pull/1@abc";
    const a = await worker.enqueue({ prUrl, idempotencyKey: key, source: "github" });
    await worker.drain();
    const b = await worker.enqueue({ prUrl, idempotencyKey: key, source: "github" });
    await worker.drain();
    expect(a.duplicated).toBe(false);
    expect(b.duplicated).toBe(true);
    expect(b.reviewId).toBe(a.reviewId);
    expect(runs).toBe(1);
    expect(messenger.sent).toHaveLength(0);
  });

  it("GitHub-triggered review survives a GitHub delivery error without crashing", async () => {
    const messenger = createFakeTeamsMessenger();
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), githubReviewDelivery: true, reviewRetryMax: 0 },
      messenger,
      githubReviewPoster: {
        async postReview() {
          throw new GithubDeliveryError("add label failed with status 500");
        },
      },
      runReview: async (req) => ({
        reviewId: req.reviewId,
        status: "completed",
        report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
      }),
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 0,
    });
    await worker.enqueue({ prUrl, idempotencyKey: "github:delivery-err", source: "github" });
    await expect(worker.drain()).resolves.toBeUndefined();
    const row = await getReviewByIdempotencyKey(pool, "github:delivery-err");
    expect(row?.status).toBe("failed");
    expect(row?.error_code).toBe("github_delivery_failed");
    expect(messenger.sent).toHaveLength(0);
  });

  it("drain resolves and records failure when runReview throws unexpectedly", async () => {
    const worker = createReviewWorker({
      pool,
      config: { ...baseConfig(), reviewRetryMax: 0 },
      messenger: createFakeTeamsMessenger(),
      runReview: async () => {
        throw new Error("unexpected");
      },
      buildReviewDeps: async () => fakeDeps,
      maxConcurrent: 1,
      retryMax: 0,
    });
    await worker.enqueue({ prUrl, idempotencyKey: "github:throw", source: "github" });
    await expect(worker.drain()).resolves.toBeUndefined();
    const row = await getReviewByIdempotencyKey(pool, "github:throw");
    expect(row?.status).toBe("failed");
    expect(row?.error_code).toBe("worker_error");
  });

  it.each([
    { status: "completed" as const, errorCode: null },
    { status: "failed" as const, errorCode: "no_comments" },
  ])(
    "runs an addressed job instead of a review and records it as $status",
    async ({ status, errorCode }) => {
      const runReview = vi.fn();
      const buildReviewDeps = vi.fn(async () => fakeDeps);
      const postReview = vi.fn();
      const messenger = createFakeTeamsMessenger();
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const addressedJob = fakeAddressedJob(async ({ reviewId }) => ({
        reviewId,
        status,
        ...(errorCode ? { error: { code: errorCode, message: "none" } } : {}),
      }));
      const worker = createReviewWorker({
        pool,
        config: { ...baseConfig(), githubReviewDelivery: true },
        messenger,
        githubReviewPoster: { postReview },
        runReview,
        buildReviewDeps,
        addressedJob,
        logger,
      });
      const { reviewId } = await worker.enqueue({
        prUrl,
        idempotencyKey: `addressed-${status}`,
        teamsConversationRef,
        kind: "addressed",
      });
      await worker.drain();

      expect(logger.info).toHaveBeenCalledWith(
        "review started",
        expect.objectContaining({ reviewId, kind: "addressed" }),
      );
      expect(addressedJob.run).toHaveBeenCalledTimes(1);
      expect(addressedJob.run).toHaveBeenCalledWith({
        prUrl,
        reviewId,
        isCurrent: expect.any(Function),
      });
      expect(runReview).not.toHaveBeenCalled();
      expect(buildReviewDeps).not.toHaveBeenCalled();
      expect(postReview).not.toHaveBeenCalled();
      expect(messenger.sent).toHaveLength(0);
      const row = await getReviewByIdempotencyKey(pool, `addressed-${status}`);
      expect(row?.status).toBe(status);
      expect(row?.error_code).toBe(errorCode);
      expect(row?.attempt_count).toBe(1);
    },
  );

  it("clears labels for an addressed job while it still waits for a slot", async () => {
    const gate = deferred<void>();
    const addressedJob = fakeAddressedJob();
    const worker = createReviewWorker({
      pool,
      config: baseConfig(),
      messenger: createFakeTeamsMessenger(),
      runReview: async (req) => {
        await gate.promise;
        return {
          reviewId: req.reviewId,
          status: "completed",
          report: { summary: NO_FINDINGS_SUMMARY, findings: [] },
        };
      },
      buildReviewDeps: async () => fakeDeps,
      addressedJob,
      maxConcurrent: 1,
    });
    await worker.enqueue({ prUrl, idempotencyKey: "slot-full", source: "github" });
    await worker.enqueue({ prUrl, idempotencyKey: "slot-addressed", kind: "addressed" });

    await vi.waitFor(() => expect(addressedJob.clearLabels).toHaveBeenCalledWith(prUrl));
    await new Promise((r) => setTimeout(r, 50));
    expect(addressedJob.run).not.toHaveBeenCalled();

    gate.resolve();
    await worker.drain();
    expect(addressedJob.run).toHaveBeenCalledTimes(1);
  });

  describe("overlapping addressed jobs", () => {
    const otherPr = "https://github.com/acme/be/pull/2";

    /** A worker running the real job, whose checks each wait for `finish(reviewId)`. */
    function setup(maxConcurrent: number) {
      const gates = new Map<string, ReturnType<typeof deferred<void>>>();
      const gate = (reviewId: string) => {
        if (!gates.has(reviewId)) gates.set(reviewId, deferred<void>());
        return gates.get(reviewId)!;
      };
      const checked: string[] = [];
      const delivered: string[] = [];
      const worker = createReviewWorker({
        pool,
        config: baseConfig(),
        messenger: createFakeTeamsMessenger(),
        runReview: vi.fn(),
        buildReviewDeps: async () => fakeDeps,
        addressedJob: createAddressedReviewJob({
          check: async ({ reviewId }) => {
            checked.push(reviewId);
            await gate(reviewId).promise;
            return { kind: "approved", headSha: "abc", checked: 1 };
          },
          deliver: async ({ reviewId }) => void delivered.push(reviewId),
          clearLabels: async () => {},
          retryMax: 0,
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        }),
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        maxConcurrent,
      });
      const add = (reviewId: string, url = prUrl) =>
        worker.enqueue({ prUrl: url, idempotencyKey: reviewId, reviewId, kind: "addressed" });
      const row = (reviewId: string) => getReviewByIdempotencyKey(pool, reviewId);
      const finish = async (reviewId: string) => {
        gate(reviewId).resolve();
        await vi.waitFor(async () =>
          expect((await row(reviewId))?.status).toMatch(/completed|failed/),
        );
      };
      const started = (...ids: string[]) => vi.waitFor(() => expect(checked).toEqual(ids));
      return { worker, add, finish, started, row, checked, delivered };
    }

    it.each([
      ["the older ends first", ["old", "new"]],
      ["the newest ends first", ["new", "old"]],
    ])("only the newest delivers when %s", async (_name, order) => {
      const t = setup(2);
      await t.add("old");
      await t.started("old");
      await t.add("new", prUrl.replace("acme/be", "Acme/BE"));
      await t.started("old", "new");
      for (const id of order) await t.finish(id);
      await t.worker.drain();

      expect(t.delivered).toEqual(["new"]);
      expect(await t.row("old")).toMatchObject({ status: "failed", error_code: "superseded" });
      expect((await t.row("new"))?.status).toBe("completed");
    });

    it("does not check a job superseded while it waits for a slot", async () => {
      const t = setup(1);
      await t.add("other", otherPr);
      await t.started("other");
      await t.add("old");
      await t.add("new");
      for (const id of ["other", "old", "new"]) await t.finish(id);
      await t.worker.drain();

      expect(t.checked).toEqual(["other", "new"]);
      expect(t.delivered).toEqual(["other", "new"]);
      expect((await t.row("old"))?.error_code).toBe("superseded");
    });

    it("lets jobs of different PRs and later jobs of the same PR deliver", async () => {
      const t = setup(2);
      await t.add("one");
      await t.add("other", otherPr);
      await t.finish("one");
      await t.finish("other");
      await t.add("later");
      await t.finish("later");
      await t.worker.drain();
      expect(t.delivered).toEqual(["one", "other", "later"]);
    });
  });

  it("rejects an addressed job when none is configured, writing no row", async () => {
    const runReview = vi.fn();
    const worker = createReviewWorker({
      pool,
      config: baseConfig(),
      messenger: createFakeTeamsMessenger(),
      runReview,
      buildReviewDeps: async () => fakeDeps,
    });
    await expect(
      worker.enqueue({ prUrl, idempotencyKey: "no-job", kind: "addressed" }),
    ).rejects.toThrow("not configured");
    await worker.drain();
    expect(await getReviewByIdempotencyKey(pool, "no-job")).toBeFalsy();
    expect(runReview).not.toHaveBeenCalled();
  });

  it("still runs an addressed job when it cannot be marked running", async () => {
    let failures = 1;
    const flakyPool = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("status = 'running'") && failures-- > 0) {
          throw new Error("connection reset");
        }
        return pool.query(sql, params);
      },
    } as unknown as Pool;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const addressedJob = fakeAddressedJob();
    const worker = createReviewWorker({
      pool: flakyPool,
      config: baseConfig(),
      messenger: createFakeTeamsMessenger(),
      runReview: vi.fn(),
      buildReviewDeps: async () => fakeDeps,
      addressedJob,
      logger,
      maxConcurrent: 1,
    });
    const first = await worker.enqueue({ prUrl, idempotencyKey: "mark-fails", kind: "addressed" });
    await worker.enqueue({ prUrl, idempotencyKey: "mark-next", kind: "addressed" });
    await worker.drain();

    expect(addressedJob.run).toHaveBeenCalledTimes(2);
    expect(addressedJob.run).toHaveBeenCalledWith(
      expect.objectContaining({ prUrl, reviewId: first.reviewId }),
    );
    expect(logger.error).toHaveBeenCalledWith(
      "could not mark review running",
      expect.objectContaining({ reviewId: first.reviewId, err: "connection reset" }),
    );
    expect((await getReviewByIdempotencyKey(pool, "mark-fails"))?.status).toBe("completed");
    expect((await getReviewByIdempotencyKey(pool, "mark-next"))?.status).toBe("completed");
  });
});

function fakeAddressedJob(
  run: AddressedReviewJob["run"] = async ({ reviewId }) => ({
    reviewId,
    status: "completed",
    report: { summary: "All 1 checked comments are addressed.", findings: [] },
  }),
) {
  return { clearLabels: vi.fn(async (_prUrl: string) => {}), run: vi.fn(run) };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}