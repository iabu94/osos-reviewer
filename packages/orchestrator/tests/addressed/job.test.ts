import { describe, expect, it, vi } from "vitest";
import type { AddressedOutcome } from "../../src/addressed/check.js";
import { AddressedDeliveryError } from "../../src/addressed/deliver.js";
import { createAddressedReviewJob } from "../../src/addressed/job.js";

const request = { prUrl: "https://github.com/acme/be/pull/1", reviewId: "rev1" };

const approved: AddressedOutcome = { kind: "approved", headSha: "abc", checked: 3 };
const open: AddressedOutcome = {
  kind: "open",
  headSha: "abc",
  checked: 3,
  open: [
    {
      comment: {
        ref: "C1",
        key: "inline:1",
        kind: "inline",
        url: "https://github.com/acme/be/pull/1#r1",
        author: "dev",
        body: "fix this",
        replies: [],
      },
      reason: "Not changed.",
    },
  ],
};
const timedOut: AddressedOutcome = {
  kind: "unchecked",
  code: "claude_timeout",
  reason: "The check timed out.",
  retryable: true,
};
const noComments: AddressedOutcome = {
  kind: "unchecked",
  code: "no_comments",
  reason: "There are no comments on this PR to check.",
  retryable: false,
};
const notPosted: AddressedOutcome = {
  kind: "unchecked",
  code: "github_delivery_failed",
  reason: "The result could not be posted.",
  retryable: false,
};

/** A job whose check returns `outcomes` in turn, and whose delivery throws `failures` in turn. */
function setup(opts: {
  outcomes?: AddressedOutcome[];
  failures?: Array<Error | undefined>;
  retryMax?: number;
} = {}) {
  const outcomes = [...(opts.outcomes ?? [approved])];
  const failures = [...(opts.failures ?? [])];
  const check = vi.fn(async () => outcomes.shift()!);
  const delivered: AddressedOutcome[] = [];
  const deliver = vi.fn(async (input: { outcome: AddressedOutcome }) => {
    delivered.push(input.outcome);
    const failure = failures.shift();
    if (failure) {
      throw failure;
    }
  });
  const clearLabels = vi.fn(async (_prUrl: string) => {});
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const sleep = vi.fn(async (_ms: number) => {});
  const job = createAddressedReviewJob({
    check,
    deliver,
    clearLabels,
    retryMax: opts.retryMax ?? 2,
    logger,
    sleep,
  });
  return { job, check, deliver, delivered, clearLabels, logger, sleep };
}

const down = (reviewPosted = false) => new AddressedDeliveryError("status 500", reviewPosted);

describe("createAddressedReviewJob", () => {
  it("checks again after a retryable failure and delivers only the final outcome", async () => {
    const t = setup({ outcomes: [timedOut, approved] });
    const result = await t.job.run(request);
    expect(t.check).toHaveBeenCalledTimes(2);
    expect(t.check).toHaveBeenCalledWith(request);
    expect(t.delivered).toEqual([approved]);
    expect(t.deliver).toHaveBeenCalledWith({ ...request, outcome: approved });
    expect(t.sleep.mock.calls).toEqual([[1000]]);
    expect(result.status).toBe("completed");
  });

  it("delivers a non-retryable unchecked outcome after one check", async () => {
    const t = setup({ outcomes: [noComments] });
    await t.job.run(request);
    expect(t.check).toHaveBeenCalledTimes(1);
    expect(t.delivered).toEqual([noComments]);
  });

  it("stops checking after retryMax retries and delivers the last outcome", async () => {
    const last: AddressedOutcome = { ...timedOut, code: "new_comments" };
    const t = setup({ outcomes: [timedOut, timedOut, last, approved], retryMax: 2 });
    const result = await t.job.run(request);
    expect(t.check).toHaveBeenCalledTimes(3);
    expect(t.delivered).toEqual([last]);
    expect(t.sleep.mock.calls).toEqual([[1000], [2000]]);
    expect(result.error?.code).toBe("new_comments");
  });

  it("retries delivery without checking again", async () => {
    const t = setup({ failures: [down(), down()] });
    const result = await t.job.run(request);
    expect(t.check).toHaveBeenCalledTimes(1);
    expect(t.delivered).toEqual([approved, approved, approved]);
    expect(t.sleep.mock.calls).toEqual([[1000], [2000]]);
    expect(result.status).toBe("completed");
  });

  it.each([
    { name: "the fallback is delivered", fallback: undefined },
    { name: "the fallback fails too", fallback: down() },
    { name: "the fallback reports a posted review", fallback: down(true) },
  ])(
    "tries once to post 'could not check' when nothing was posted ($name)",
    async ({ fallback }) => {
      const t = setup({ failures: [down(), down(), fallback], retryMax: 1 });
      const result = await t.job.run(request);
      expect(t.delivered).toEqual([approved, approved, notPosted]);
      expect(result).toEqual({
        reviewId: "rev1",
        status: "failed",
        error: { code: "github_delivery_failed", message: expect.stringContaining("status 500") },
      });
    },
  );

  it("treats an unknown delivery error as nothing posted", async () => {
    const t = setup({ failures: [new Error("socket hang up")], retryMax: 0 });
    const result = await t.job.run(request);
    expect(t.delivered).toEqual([approved, notPosted]);
    expect(result.error).toEqual({ code: "github_delivery_failed", message: "socket hang up" });
  });

  it.each([
    { name: "on the last attempt", failures: [down(), down(true)] },
    { name: "only on an earlier attempt", failures: [down(true), down(false)] },
  ])("posts no fallback when a review was posted $name", async ({ failures }) => {
    const t = setup({ failures, retryMax: 1 });
    const result = await t.job.run(request);
    expect(t.delivered).toEqual([approved, approved]);
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("github_delivery_failed");
  });

  it.each([
    { outcome: approved, summary: "All 3 checked comments are addressed." },
    { outcome: open, summary: "1 of 3 checked comments still open." },
  ])("reports a delivered $outcome.kind outcome as completed", async ({ outcome, summary }) => {
    const t = setup({ outcomes: [outcome] });
    expect(await t.job.run(request)).toEqual({
      reviewId: "rev1",
      status: "completed",
      report: { summary, findings: [] },
    });
  });

  it("reports an unchecked outcome as failed with its code", async () => {
    const t = setup({ outcomes: [noComments] });
    expect(await t.job.run(request)).toEqual({
      reviewId: "rev1",
      status: "failed",
      error: { code: "no_comments", message: "There are no comments on this PR to check." },
    });
  });

  it("delivers 'could not check' when the check itself throws", async () => {
    const t = setup();
    t.check.mockRejectedValueOnce(new Error("no deps"));
    const result = await t.job.run(request);
    expect(t.delivered).toEqual([
      { kind: "unchecked", code: "check_failed", reason: "The check failed.", retryable: false },
    ]);
    expect(result.error?.code).toBe("check_failed");
  });

  it("warns instead of throwing when labels cannot be cleared", async () => {
    const t = setup();
    t.clearLabels.mockRejectedValueOnce(new Error("status 500"));
    await expect(t.job.clearLabels(request.prUrl)).resolves.toBeUndefined();
    expect(t.clearLabels).toHaveBeenCalledWith(request.prUrl);
    expect(t.logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ err: "status 500" }),
    );
  });
});
