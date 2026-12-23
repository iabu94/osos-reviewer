import { describe, expect, it } from "vitest";
import {
  ORP_REVIEW_COMPLETED_LABEL,
  ORP_REVIEW_PENDING_LABEL,
  createGithubReviewPoster,
  GithubDeliveryError,
} from "../src/github-review.js";
import { reviewIdMarker } from "../src/github-review-markdown.js";
import type { ReviewResult } from "@osos-reviewer/shared";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

type Call = { method: string; url: string; body?: unknown };

type FakeOpts = {
  existingReviews?: Array<{ body?: string }>;
  /** Status returned by DELETE label calls, keyed by decoded label name. */
  deleteStatus?: Record<string, number>;
  addLabelStatus?: number;
  createReviewStatus?: number;
};

function fakeGithub(opts: FakeOpts = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, ...(body !== undefined ? { body } : {}) });
    if (url.endsWith("/pulls/1")) {
      return jsonResponse({
        title: "feat: demo",
        head: { ref: "feat", sha: "abc123" },
        base: { ref: "main" },
      });
    }
    if (url.includes("/pulls/1/files")) {
      return jsonResponse([{ filename: "src/A.cs" }]);
    }
    if (url.endsWith("/pulls/1/reviews") && method === "GET") {
      return jsonResponse(opts.existingReviews ?? []);
    }
    if (url.endsWith("/pulls/1/reviews") && method === "POST") {
      const status = opts.createReviewStatus ?? 201;
      if (status >= 400) return new Response("fail", { status });
      return jsonResponse(
        {
          id: 99,
          html_url: "https://github.com/acme/be/pull/1#pullrequestreview-99",
        },
        status,
      );
    }
    if (url.endsWith("/issues/1/labels") && method === "POST") {
      const status = opts.addLabelStatus ?? 200;
      return status >= 400 ? new Response("fail", { status }) : jsonResponse([], status);
    }
    const del = url.match(/\/issues\/1\/labels\/(.+)$/);
    if (del && method === "DELETE") {
      const label = decodeURIComponent(del[1]!);
      const status = opts.deleteStatus?.[label] ?? 200;
      return status === 204 || status >= 400
        ? new Response(null, { status })
        : jsonResponse([], status);
    }
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const prUrl = "https://github.com/acme/be/pull/1";
const labelsBase = "https://api.github.com/repos/acme/be/issues/1/labels";

const finding = {
  category: "coding_standard" as const,
  severity: "high" as const,
  confidence: "confirmed" as const,
  title: "Missing null check",
  description: "desc",
  evidence: "evidence",
  repo: "acme/be",
  filePath: "src/A.cs",
  lineStart: 10,
};

const withFindings: ReviewResult = {
  reviewId: "rev1",
  status: "completed",
  report: { summary: "one issue", findings: [finding] },
};
const noFindings: ReviewResult = {
  reviewId: "rev1",
  status: "completed",
  report: { summary: "ok", findings: [] },
};
const failed: ReviewResult = {
  reviewId: "rev1",
  status: "failed",
  error: { code: "claude_timeout", message: "timed out" },
};

function reviewPosts(calls: Call[]) {
  return calls.filter((c) => c.method === "POST" && c.url.endsWith("/pulls/1/reviews"));
}
function labelOps(calls: Call[]) {
  return calls
    .filter((c) => c.url.includes("/issues/1/labels"))
    .map((c) => ({
      method: c.method,
      target:
        c.method === "POST"
          ? (c.body as { labels: string[] }).labels.join(",")
          : decodeURIComponent(c.url.split("/labels/")[1]!),
    }));
}

describe("createGithubReviewPoster orp-review label workflow", () => {
  it("findings: posts one COMMENT review with inline comments, adds pending, removes completed", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({ prUrl, result: withFindings });

    expect(out).toEqual({
      status: "created",
      title: "feat: demo",
      headSha: "abc123",
      htmlUrl: "https://github.com/acme/be/pull/1#pullrequestreview-99",
      label: ORP_REVIEW_PENDING_LABEL,
    });
    const posts = reviewPosts(gh.calls);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toMatchObject({ event: "COMMENT", commit_id: "abc123" });
    const payload = posts[0]!.body as { body: string; comments: unknown[] };
    expect(payload.body).toContain(reviewIdMarker("rev1"));
    expect(payload.comments).toHaveLength(1);
    expect(labelOps(gh.calls)).toEqual([
      { method: "POST", target: ORP_REVIEW_PENDING_LABEL },
      { method: "DELETE", target: ORP_REVIEW_COMPLETED_LABEL },
    ]);
    const del = gh.calls.find((c) => c.method === "DELETE")!;
    expect(del.url).toBe(`${labelsBase}/orp-review%3Acompleted`);
    expect(gh.calls.some((c) => c.url.includes("graphql"))).toBe(false);
  });

  it("no findings: posts NO review, adds completed, removes pending", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({ prUrl, result: noFindings });

    expect(out).toEqual({
      status: "skipped",
      title: "feat: demo",
      headSha: "abc123",
      label: ORP_REVIEW_COMPLETED_LABEL,
    });
    expect(reviewPosts(gh.calls)).toHaveLength(0);
    expect(gh.calls.some((c) => c.url.endsWith("/pulls/1/reviews"))).toBe(false);
    expect(labelOps(gh.calls)).toEqual([
      { method: "POST", target: ORP_REVIEW_COMPLETED_LABEL },
      { method: "DELETE", target: ORP_REVIEW_PENDING_LABEL },
    ]);
    const del = gh.calls.find((c) => c.method === "DELETE")!;
    expect(del.url).toBe(`${labelsBase}/orp-review%3Apending`);
  });

  it("no findings: completed review without a report is treated as clean", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({
      prUrl,
      result: { reviewId: "rev1", status: "completed" },
    });
    expect(out.label).toBe(ORP_REVIEW_COMPLETED_LABEL);
    expect(reviewPosts(gh.calls)).toHaveLength(0);
  });

  it("failed review: posts failure COMMENT review and applies no orp-review label", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({ prUrl, result: failed });

    expect(out.label).toBeNull();
    expect(reviewPosts(gh.calls)).toHaveLength(1);
    expect(labelOps(gh.calls)).toEqual([]);
  });

  it("idempotent skip retry with findings: does not re-post review but still sets pending", async () => {
    const gh = fakeGithub({
      existingReviews: [{ body: `prior\n${reviewIdMarker("rev1")}\n` }],
    });
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({ prUrl, result: withFindings });

    expect(out.status).toBe("skipped");
    expect(out.label).toBe(ORP_REVIEW_PENDING_LABEL);
    expect(reviewPosts(gh.calls)).toHaveLength(0);
    expect(labelOps(gh.calls)).toEqual([
      { method: "POST", target: ORP_REVIEW_PENDING_LABEL },
      { method: "DELETE", target: ORP_REVIEW_COMPLETED_LABEL },
    ]);
  });

  it("idempotent skip retry without findings: no review, sets completed", async () => {
    const gh = fakeGithub({
      existingReviews: [{ body: reviewIdMarker("rev1") }],
    });
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({ prUrl, result: noFindings });
    expect(out.label).toBe(ORP_REVIEW_COMPLETED_LABEL);
    expect(reviewPosts(gh.calls)).toHaveLength(0);
    expect(labelOps(gh.calls).map((o) => o.target)).toEqual([
      ORP_REVIEW_COMPLETED_LABEL,
      ORP_REVIEW_PENDING_LABEL,
    ]);
  });

  it("ignores 404 when removing the opposite label", async () => {
    const gh = fakeGithub({
      deleteStatus: {
        [ORP_REVIEW_COMPLETED_LABEL]: 404,
        [ORP_REVIEW_PENDING_LABEL]: 404,
      },
    });
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    await expect(poster.postReview({ prUrl, result: withFindings })).resolves.toMatchObject({
      label: ORP_REVIEW_PENDING_LABEL,
    });
    await expect(poster.postReview({ prUrl, result: noFindings })).resolves.toMatchObject({
      label: ORP_REVIEW_COMPLETED_LABEL,
    });
  });

  it("throws GithubDeliveryError when removing the opposite label fails with 500", async () => {
    const gh = fakeGithub({ deleteStatus: { [ORP_REVIEW_COMPLETED_LABEL]: 500 } });
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    await expect(
      poster.postReview({ prUrl, result: withFindings }),
    ).rejects.toMatchObject({
      name: "GithubDeliveryError",
      code: "github_delivery_failed",
      message: expect.stringContaining("remove label orp-review:completed failed"),
    });
  });

  it("throws GithubDeliveryError when adding a label fails", async () => {
    const gh = fakeGithub({ addLabelStatus: 500 });
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    await expect(
      poster.postReview({ prUrl, result: noFindings }),
    ).rejects.toMatchObject({
      code: "github_delivery_failed",
      message: expect.stringContaining("add label orp-review:completed failed"),
    });
  });

  it("throws GithubDeliveryError on review create 500 and does not label", async () => {
    const gh = fakeGithub({ createReviewStatus: 500 });
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    await expect(
      poster.postReview({ prUrl, result: withFindings }),
    ).rejects.toBeInstanceOf(GithubDeliveryError);
    expect(labelOps(gh.calls)).toEqual([]);
  });
});

describe("inline comment 422 fallback", () => {
  it("reposts the review without inline comments when GitHub rejects a line with 422", async () => {
    const posts: Array<{ comments: unknown[]; body: string }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/pulls/1")) {
        return jsonResponse({ title: "feat: demo", head: { ref: "feat", sha: "abc123" }, base: { ref: "main" } });
      }
      if (url.includes("/pulls/1/files")) return jsonResponse([{ filename: "src/A.cs" }]);
      if (url.endsWith("/pulls/1/reviews") && method === "GET") return jsonResponse([]);
      if (url.endsWith("/pulls/1/reviews") && method === "POST") {
        const body = JSON.parse(String(init!.body));
        posts.push(body);
        if (body.comments.length > 0) return new Response("line must be part of the diff", { status: 422 });
        return jsonResponse({ id: 5, html_url: "https://example/review/5" }, 201);
      }
      if (url.includes("/issues/1/labels")) return jsonResponse([]);
      throw new Error("unexpected " + method + " " + url);
    }) as typeof fetch;
    const poster = createGithubReviewPoster({ token: "t", fetchImpl });
    const out = await poster.postReview({ prUrl, result: withFindings });
    expect(out.status).toBe("created");
    expect(posts).toHaveLength(2);
    expect(posts[0]!.comments.length).toBeGreaterThan(0);
    expect(posts[1]!.comments).toEqual([]);
    expect(posts[1]!.body).toContain("Inline comments moved to summary");
    expect(posts[1]!.body).toContain("src/A.cs:");
  });

  it("does not retry a 422 when there were no inline comments", async () => {
    let posts = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.endsWith("/pulls/1")) {
        return jsonResponse({ title: "feat: demo", head: { ref: "feat", sha: "abc123" }, base: { ref: "main" } });
      }
      if (url.includes("/pulls/1/files")) return jsonResponse([]);
      if (url.endsWith("/pulls/1/reviews") && method === "GET") return jsonResponse([]);
      if (url.endsWith("/pulls/1/reviews") && method === "POST") {
        posts++;
        return new Response("bad", { status: 422 });
      }
      throw new Error("unexpected " + method + " " + url);
    }) as typeof fetch;
    const poster = createGithubReviewPoster({ token: "t", fetchImpl });
    await expect(poster.postReview({ prUrl, result: withFindings })).rejects.toBeInstanceOf(GithubDeliveryError);
    expect(posts).toBe(1);
  });
});
