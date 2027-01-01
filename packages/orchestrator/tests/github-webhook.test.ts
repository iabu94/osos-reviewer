import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  addressedReviewIdempotencyKey,
  githubReviewIdempotencyKey,
  handleGithubWebhook,
  verifyGithubSignature,
  type GithubWebhookWorker,
} from "../src/github-webhook.js";

const secret = "gh-webhook-secret";
const repos = [
  { githubRepo: "pbsgears/ososerp" },
  { githubRepo: "pbsgears/ososerp-web" },
  {},
];

function sign(body: Buffer | string, key = secret): string {
  return `sha256=${createHmac("sha256", key).update(body).digest("hex")}`;
}

function prPayload(overrides: {
  action?: string;
  draft?: boolean;
  fullName?: string;
  labels?: unknown[];
  headSha?: string;
  omitHead?: boolean;
  label?: string;
  state?: string;
  title?: string;
  headRef?: string;
  baseRef?: string;
} = {}) {
  return {
    action: overrides.action ?? "opened",
    number: 42,
    ...(overrides.label ? { label: { name: overrides.label } } : {}),
    pull_request: {
      number: 42,
      state: overrides.state ?? "open",
      ...(overrides.title ? { title: overrides.title } : {}),
      draft: overrides.draft ?? false,
      html_url: `https://github.com/${overrides.fullName ?? "pbsgears/ososerp"}/pull/42`,
      labels: overrides.labels ?? [],
      ...(overrides.omitHead
        ? {}
        : { head: { sha: overrides.headSha ?? "deadbeef", ref: overrides.headRef } }),
      ...(overrides.baseRef ? { base: { ref: overrides.baseRef } } : {}),
    },
    repository: { full_name: overrides.fullName ?? "pbsgears/ososerp" },
  };
}

function fakeWorker(impl?: GithubWebhookWorker["enqueue"]) {
  const calls: Parameters<GithubWebhookWorker["enqueue"]>[0][] = [];
  const worker: GithubWebhookWorker = {
    async enqueue(input) {
      calls.push(input);
      if (impl) return impl(input);
      return { reviewId: "rid-gh", duplicated: false };
    },
  };
  return { worker, calls };
}

async function send(
  payload: unknown,
  opts: {
    event?: string;
    signature?: string | null;
    secret?: string | undefined;
    worker?: GithubWebhookWorker;
    raw?: string;
    /** null sends no delivery header. */
    delivery?: string | null;
    reviewDeliveryEnabled?: boolean;
    listPullFilePaths?: () => Promise<string[]>;
  } = {},
) {
  const raw = opts.raw ?? JSON.stringify(payload);
  const body = Buffer.from(raw, "utf8");
  const signature =
    opts.signature === null ? undefined : (opts.signature ?? sign(body));
  const { worker, calls } = fakeWorker();
  const result = await handleGithubWebhook(
    {
      headers: {
        signature,
        event: opts.event ?? "pull_request",
        delivery: opts.delivery === null ? undefined : (opts.delivery ?? "delivery-1"),
      },
      rawBody: body,
    },
    {
      secret: "secret" in opts ? opts.secret : secret,
      repos,
      worker: opts.worker ?? worker,
      reviewDeliveryEnabled: opts.reviewDeliveryEnabled,
      listPullFilePaths: opts.listPullFilePaths,
    },
  );
  return { result, calls };
}

describe("verifyGithubSignature", () => {
  it("accepts a valid sha256 signature", () => {
    const body = Buffer.from("{}");
    expect(verifyGithubSignature(body, sign(body), secret)).toBe(true);
  });
  it("rejects wrong secret, missing header, wrong prefix, and malformed hex", () => {
    const body = Buffer.from("{}");
    expect(verifyGithubSignature(body, sign(body, "other"), secret)).toBe(false);
    expect(verifyGithubSignature(body, undefined, secret)).toBe(false);
    expect(verifyGithubSignature(body, "sha1=abc", secret)).toBe(false);
    expect(verifyGithubSignature(body, "sha256=zz", secret)).toBe(false);
    expect(verifyGithubSignature(body, sign(body), "")).toBe(false);
    expect(verifyGithubSignature(body, sign(body), undefined)).toBe(false);
  });
  it("rejects a signature computed over a different body", () => {
    expect(verifyGithubSignature(Buffer.from("{\"a\":1}"), sign("{}"), secret)).toBe(false);
  });
});

describe("handleGithubWebhook", () => {
  it("returns 401 when signature is missing", async () => {
    const { result, calls } = await send(prPayload(), { signature: null });
    expect(result.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("returns 401 when signature is invalid", async () => {
    const { result, calls } = await send(prPayload(), { signature: sign("{}", "wrong") });
    expect(result.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("fails closed with 401 when GITHUB_WEBHOOK_SECRET is not configured", async () => {
    const body = Buffer.from(JSON.stringify(prPayload()));
    for (const s of [undefined, ""]) {
      const { result, calls } = await send(prPayload(), {
        secret: s,
        signature: sign(body, ""),
      });
      expect(result.status).toBe(401);
      expect(calls).toHaveLength(0);
    }
  });

  it("answers ping with 200", async () => {
    const { result, calls } = await send({ zen: "Keep it logically awesome." }, { event: "ping" });
    expect(result).toEqual({ status: 200, body: { ok: true, event: "ping" } });
    expect(calls).toHaveLength(0);
  });

  it("ignores non pull_request events", async () => {
    const { result, calls } = await send({}, { event: "issue_comment" });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: "ignored", reason: "unsupported_event" });
    expect(calls).toHaveLength(0);
  });

  it.each(["opened", "ready_for_review"])(
    "accepts non-draft pull_request %s and enqueues without Teams context",
    async (action) => {
      const { result, calls } = await send(prPayload({ action }));
      expect(result.status).toBe(202);
      expect(result.body).toEqual({
        status: "accepted",
        reviewId: "rid-gh",
        duplicated: false,
        prUrl: "https://github.com/pbsgears/ososerp/pull/42",
      });
      expect(calls).toEqual([
        {
          prUrl: "https://github.com/pbsgears/ososerp/pull/42",
          idempotencyKey: "github:https://github.com/pbsgears/ososerp/pull/42@deadbeef",
          teamsConversationRef: null,
          source: "github",
        },
      ]);
    },
  );

  it.each([
    "synchronize",
    "unlabeled",
    "closed",
    "edited",
    "converted_to_draft",
    "review_requested",
    "reopened",
  ])("ignores pull_request action %s", async (action) => {
    const { result, calls } = await send(prPayload({ action }));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: "ignored", reason: "unsupported_action", action });
    expect(calls).toHaveLength(0);
  });

  it.each(["opened", "ready_for_review"])("ignores draft PRs (%s)", async (action) => {
    const { result, calls } = await send(prPayload({ action, draft: true }));
    expect(result.body).toMatchObject({ status: "ignored", reason: "draft_pull_request" });
    expect(calls).toHaveLength(0);
  });

  it.each([
    "orp-review:pending",
    "orp-review:completed",
    "agent-review:addressed",
    "agent-review:approved",
  ])(
    "ignores PRs already labeled %s",
    async (label) => {
      const { result, calls } = await send(
        prPayload({ labels: [{ id: 1, name: "bug" }, { id: 2, name: label }] }),
      );
      expect(result.body).toMatchObject({ status: "ignored", reason: "already_reviewed", label });
      expect(calls).toHaveLength(0);
    },
  );

  it.each(["agent-review:addressed", "agent-review:approved"])(
    "ignores ready_for_review on a PR labeled %s",
    async (label) => {
      const { result, calls } = await send(
        prPayload({ action: "ready_for_review", labels: [{ name: label }] }),
      );
      expect(result.body).toMatchObject({ status: "ignored", reason: "already_reviewed", label });
      expect(calls).toHaveLength(0);
    },
  );

  it("does not treat gb-review labels as already reviewed", async () => {
    const { result, calls } = await send(
      prPayload({ labels: [{ name: "gb-review:pending" }] }),
    );
    expect(result.status).toBe(202);
    expect(calls).toHaveLength(1);
  });

  it("ignores repositories not configured in REPOS_JSON", async () => {
    const { result, calls } = await send(prPayload({ fullName: "someone/else" }));
    expect(result.body).toMatchObject({ status: "ignored", reason: "unconfigured_repository" });
    expect(calls).toHaveLength(0);
  });

  it("matches repository.full_name case-insensitively", async () => {
    const { result, calls } = await send(prPayload({ fullName: "PBSGears/OSOSERP-Web" }));
    expect(result.status).toBe(202);
    expect(calls).toHaveLength(1);
  });

  it("ignores malformed JSON and incomplete payloads without throwing", async () => {
    const bad = await send(null, { raw: "{not json" });
    expect(bad.result.body).toMatchObject({ status: "ignored", reason: "invalid_payload" });
    const arr = await send(null, { raw: "[]" });
    expect(arr.result.body).toMatchObject({ status: "ignored", reason: "invalid_payload" });
    const noPr = await send({ action: "opened", repository: { full_name: "pbsgears/ososerp" } });
    expect(noPr.result.body).toMatchObject({ status: "ignored", reason: "invalid_payload" });
    const noHead = await send(prPayload({ omitHead: true }));
    expect(noHead.result.body).toMatchObject({ status: "ignored", reason: "invalid_payload" });
    expect([bad, arr, noPr, noHead].every((r) => r.calls.length === 0)).toBe(true);
  });

  it("returns 500 without throwing when enqueue fails (e.g. DB down)", async () => {
    const error = vi.fn();
    const body = Buffer.from(JSON.stringify(prPayload()));
    const result = await handleGithubWebhook(
      { headers: { signature: sign(body), event: "pull_request" }, rawBody: body },
      {
        secret,
        repos,
        worker: {
          enqueue: async () => {
            throw new Error("connection refused");
          },
        },
        logger: { info() {}, warn() {}, error },
      },
    );
    expect(result).toEqual({ status: 500, body: { error: "internal_error" } });
    expect(error).toHaveBeenCalled();
  });

  it("reports duplicated deliveries returned by the worker", async () => {
    const { worker } = fakeWorker(async () => ({ reviewId: "rid-gh", duplicated: true }));
    const { result } = await send(prPayload(), { worker });
    expect(result.status).toBe(202);
    expect(result.body).toMatchObject({ duplicated: true, reviewId: "rid-gh" });
  });

  it("builds a stable idempotency key from PR URL and head SHA", () => {
    expect(githubReviewIdempotencyKey("https://github.com/A/B/pull/1", "sha1")).toBe(
      "github:https://github.com/a/b/pull/1@sha1",
    );
    expect(githubReviewIdempotencyKey("https://github.com/A/B/pull/1", "sha2")).not.toBe(
      githubReviewIdempotencyKey("https://github.com/A/B/pull/1", "sha1"),
    );
  });

  it("ignores branch-sync / promotion PRs by default and logs the skip", async () => {
    const info = vi.fn();
    const payload = {
      action: "opened",
      number: 16585,
      pull_request: {
        number: 16585,
        draft: false,
        title: "chore(UI): Shipping FSC feature changes to FSC qa [FSC-00001]",
        html_url: "https://github.com/pbsgears/ososerp/pull/16585",
        labels: [],
        head: { sha: "deadbeef", ref: "fsc/v14/feature" },
        base: { ref: "fsc/v14/qa" },
      },
      repository: { full_name: "pbsgears/ososerp" },
    };
    const body = Buffer.from(JSON.stringify(payload));
    const { worker, calls } = fakeWorker();
    const result = await handleGithubWebhook(
      { headers: { signature: sign(body), event: "pull_request", delivery: "d-sync" }, rawBody: body },
      { secret, repos, worker, logger: { info, warn() {}, error() {} } },
    );
    expect(result).toEqual({
      status: 200,
      body: {
        status: "ignored",
        reason: "branch_sync_pr",
        headRef: "fsc/v14/feature",
        baseRef: "fsc/v14/qa",
        matchReason: "long_lived_branch_to_branch",
      },
    });
    expect(calls).toHaveLength(0);
    expect(info).toHaveBeenCalledWith(
      "github webhook ignored: branch sync/promotion PR",
      expect.objectContaining({ number: 16585, matchReason: "long_lived_branch_to_branch" }),
    );
  });

  it("reviews branch-sync PRs when skipBranchSyncPrs is false", async () => {
    const payload = {
      action: "opened",
      number: 16585,
      pull_request: {
        number: 16585,
        draft: false,
        title: "chore(UI): Shipping FSC feature changes to FSC qa [FSC-00001]",
        html_url: "https://github.com/pbsgears/ososerp/pull/16585",
        labels: [],
        head: { sha: "deadbeef", ref: "fsc/v14/feature" },
        base: { ref: "fsc/v14/qa" },
      },
      repository: { full_name: "pbsgears/ososerp" },
    };
    const body = Buffer.from(JSON.stringify(payload));
    const { worker, calls } = fakeWorker();
    const result = await handleGithubWebhook(
      { headers: { signature: sign(body), event: "pull_request" }, rawBody: body },
      { secret, repos, worker, skipBranchSyncPrs: false },
    );
    expect(result.status).toBe(202);
    expect(calls).toHaveLength(1);
  });
});

describe("handleGithubWebhook: agent-review:addressed", () => {
  const url = "https://github.com/pbsgears/ososerp/pull/42";

  function labeled(overrides: Parameters<typeof prPayload>[0] = {}) {
    return prPayload({
      action: "labeled",
      label: "agent-review:addressed",
      labels: [{ name: "agent-review:addressed" }, { name: "orp-review:pending" }],
      ...overrides,
    });
  }

  it("enqueues a re-review, even on a PR already reviewed", async () => {
    const { result, calls } = await send(labeled());
    expect(result).toEqual({
      status: 202,
      body: { status: "accepted", reviewId: "rid-gh", duplicated: false, prUrl: url },
    });
    expect(calls).toEqual([
      {
        prUrl: url,
        idempotencyKey: `github-addressed:${url}:delivery-1`,
        teamsConversationRef: null,
        source: "github",
        kind: "addressed",
      },
    ]);
  });

  it("keys on the delivery, not the commit", async () => {
    const first = await send(labeled(), { delivery: "delivery-1" });
    const readded = await send(labeled(), { delivery: "delivery-2" });
    const redelivered = await send(labeled(), { delivery: "delivery-1" });
    expect(readded.calls[0]!.idempotencyKey).not.toBe(first.calls[0]!.idempotencyKey);
    expect(redelivered.calls[0]!.idempotencyKey).toBe(first.calls[0]!.idempotencyKey);
  });

  it("keys on the head SHA when the delivery header is missing", async () => {
    const { calls } = await send(labeled(), { delivery: null });
    expect(calls[0]!.idempotencyKey).toBe(`github-addressed:${url}:deadbeef`);
  });

  it("lowercases the PR URL in the key", () => {
    expect(addressedReviewIdempotencyKey("https://github.com/A/B/pull/1", "D-1")).toBe(
      "github-addressed:https://github.com/a/b/pull/1:D-1",
    );
  });

  it.each(["orp-review:pending", "agent-review:approved", "bug"])(
    "ignores adding %s to a PR that has the addressed label",
    async (label) => {
      const { result, calls } = await send(labeled({ label }));
      expect(result.body).toMatchObject({ status: "ignored", reason: "unsupported_label" });
      expect(calls).toHaveLength(0);
    },
  );

  it.each([
    ["draft_pull_request", { draft: true }],
    ["closed_pull_request", { state: "closed" }],
    ["unconfigured_repository", { fullName: "someone/else" }],
  ])("ignores with %s", async (reason, overrides) => {
    const { result, calls } = await send(labeled(overrides));
    expect(result.body).toMatchObject({ status: "ignored", reason });
    expect(calls).toHaveLength(0);
  });

  it("ignores the label when review delivery is disabled", async () => {
    const { result, calls } = await send(labeled(), { reviewDeliveryEnabled: false });
    expect(result).toEqual({
      status: 200,
      body: { status: "ignored", reason: "delivery_disabled" },
    });
    expect(calls).toHaveLength(0);
  });

  it("still enqueues a branch-sync PR", async () => {
    const sync = { headRef: "fsc/v14/feature", baseRef: "fsc/v14/qa" };
    const opened = await send(prPayload(sync));
    expect(opened.result.body).toMatchObject({ status: "ignored", reason: "branch_sync_pr" });

    const { calls } = await send(labeled(sync));
    expect(calls).toHaveLength(1);
  });

  it("still enqueues a PR that only changes Brain/ files", async () => {
    const brainOnly = { listPullFilePaths: async () => ["Brain/notes.md"] };
    const opened = await send(prPayload(), brainOnly);
    expect(opened.result.body).toMatchObject({ status: "ignored", reason: "brain_docs_only_pr" });

    const { calls } = await send(labeled(), brainOnly);
    expect(calls).toHaveLength(1);
  });
});
