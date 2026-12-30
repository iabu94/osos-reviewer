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
  it("findings: posts one REQUEST_CHANGES review with inline comments, adds pending, removes completed", async () => {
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
    expect(posts[0]!.body).toMatchObject({ event: "REQUEST_CHANGES", commit_id: "abc123" });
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

  it("minor-only findings: posts the review inline as REQUEST_CHANGES and labels pending", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({
      prUrl,
      result: { reviewId: "rev1", status: "completed", report: { summary: "nit", findings: [{ ...finding, severity: "low" }] } },
    });
    expect(out).toMatchObject({ status: "created", label: ORP_REVIEW_PENDING_LABEL });
    const posts = reviewPosts(gh.calls);
    expect(posts).toHaveLength(1);
    expect((posts[0]!.body as { event: string }).event).toBe("REQUEST_CHANGES");
    expect((posts[0]!.body as { comments: unknown[] }).comments).toHaveLength(1);
    expect(labelOps(gh.calls)).toEqual([
      { method: "POST", target: ORP_REVIEW_PENDING_LABEL },
      { method: "DELETE", target: ORP_REVIEW_COMPLETED_LABEL },
    ]);
  });

  it("idempotent skip retry for minor-only findings: recognizes the posted review, sets pending", async () => {
    const gh = fakeGithub({
      existingReviews: [{ body: "prior\n" + reviewIdMarker("rev1") }],
    });
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({
      prUrl,
      result: { reviewId: "rev1", status: "completed", report: { summary: "nit", findings: [{ ...finding, severity: "info" }] } },
    });
    expect(out.status).toBe("skipped");
    expect(out.label).toBe(ORP_REVIEW_PENDING_LABEL);
    expect(reviewPosts(gh.calls)).toHaveLength(0);
    expect(labelOps(gh.calls).map((o) => o.target)).toEqual([
      ORP_REVIEW_PENDING_LABEL,
      ORP_REVIEW_COMPLETED_LABEL,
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

type Posted = { comments: Array<{ path: string; line: number }>; body: string; event?: string };

/**
 * Fake GitHub where inline comments on the given lines are rejected with 422.
 * Pending probe reviews (no event) are accepted unless they contain a bad line.
 */
function rejectingGithub(badLines: number[], opts: { rejectAllWithComments?: boolean } = {}) {
  const posts: Posted[] = [];
  const probes: Posted[] = [];
  const deleted: number[] = [];
  let nextId = 100;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/pulls/1")) {
      return jsonResponse({ title: "feat: demo", head: { ref: "feat", sha: "abc123" }, base: { ref: "main" } });
    }
    if (url.includes("/pulls/1/files")) return jsonResponse([{ filename: "src/A.cs" }]);
    if (url.endsWith("/pulls/1/reviews") && method === "GET") return jsonResponse([]);
    if (url.endsWith("/pulls/1/reviews") && method === "POST") {
      const body = JSON.parse(String(init!.body)) as Posted;
      const bad =
        body.comments.length > 0 &&
        (opts.rejectAllWithComments || body.comments.some((c) => badLines.includes(c.line)));
      if (body.event === undefined) {
        probes.push(body);
        if (bad) return new Response("line must be part of the diff", { status: 422 });
        return jsonResponse({ id: nextId++, state: "PENDING" }, 200);
      }
      posts.push(body);
      if (bad) return new Response("line must be part of the diff", { status: 422 });
      return jsonResponse({ id: 5, html_url: "https://example/review/5" }, 201);
    }
    const del = url.match(/\/pulls\/1\/reviews\/(\d+)$/);
    if (del && method === "DELETE") {
      deleted.push(Number(del[1]));
      return new Response(null, { status: 204 });
    }
    if (url.includes("/issues/1/labels")) return jsonResponse([]);
    throw new Error("unexpected " + method + " " + url);
  }) as typeof fetch;
  return { posts, probes, deleted, fetchImpl };
}

function findingsAt(lines: Array<[number, "high" | "medium" | "low" | "info"]>): ReviewResult {
  return {
    reviewId: "rev1",
    status: "completed",
    report: {
      summary: "s",
      findings: lines.map(([line, severity]) => ({
        ...finding,
        severity,
        title: "finding at " + line,
        lineStart: line,
      })),
    },
  };
}

describe("inline comment 422 fallback", () => {
  it("keeps the other inline comments when GitHub rejects one line with 422", async () => {
    const gh = rejectingGithub([20]);
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({
      prUrl,
      result: findingsAt([[10, "medium"], [20, "low"], [30, "info"]]),
    });
    expect(out.status).toBe("created");
    expect(gh.posts).toHaveLength(2);
    expect(gh.posts[0]!.comments.map((c) => c.line)).toEqual([10, 20, 30]);
    expect(gh.posts[1]!.comments.map((c) => c.line)).toEqual([10, 30]);
    expect(gh.posts[1]!.event).toBe("REQUEST_CHANGES");
    expect(gh.posts[1]!.body).toContain("3 comments: 1 medium, 1 low, 1 info.");
    expect(gh.posts[1]!.body).toContain(
      "- **[LOW]** finding at 20 (" + String.fromCharCode(96) + "src/A.cs:20" + String.fromCharCode(96) + ") — GitHub rejected the inline placement",
    );
    // Probe reviews are pending (never submitted) and deleted afterwards.
    expect(gh.probes.every((p) => p.event === undefined)).toBe(true);
    expect(gh.deleted).toHaveLength(gh.probes.filter((p) => !p.comments.some((c) => c.line === 20)).length);
  });

  it("isolates several rejected comments", async () => {
    const gh = rejectingGithub([10, 40]);
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({
      prUrl,
      result: findingsAt([[10, "low"], [20, "medium"], [30, "info"], [40, "high"], [50, "low"]]),
    });
    expect(out.status).toBe("created");
    const last = gh.posts[gh.posts.length - 1]!;
    expect(last.comments.map((c) => c.line)).toEqual([20, 50, 30]);
    expect(last.body).toContain("finding at 10");
    expect(last.body).toContain("finding at 40");
    expect(last.body).toContain("Not posted inline (2):");
  });

  it("falls back to a body-only review when every inline comment is rejected", async () => {
    const gh = rejectingGithub([], { rejectAllWithComments: true });
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({ prUrl, result: withFindings });
    expect(out.status).toBe("created");
    const last = gh.posts[gh.posts.length - 1]!;
    expect(last.comments).toEqual([]);
    expect(last.body).toContain("GitHub rejected the inline placement");
    expect(last.body).toContain("src/A.cs:10");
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

describe("REQUEST_CHANGES delivery", () => {
  type OwnOpts = {
    author?: string;
    login?: string;
    badLines?: number[];
    existingReviews?: Array<{ body?: string; state?: string }>;
  };

  /** Fake GitHub that refuses REQUEST_CHANGES when the PR author is the token user. */
  function ownPrGithub(o: OwnOpts) {
    const posts: Posted[] = [];
    const probes: Posted[] = [];
    let userCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "https://api.github.com/user") {
        userCalls++;
        return o.login ? jsonResponse({ login: o.login }) : new Response("nope", { status: 403 });
      }
      if (url.endsWith("/pulls/1")) {
        return jsonResponse({
          title: "feat: demo",
          head: { ref: "feat", sha: "abc123" },
          base: { ref: "main" },
          ...(o.author ? { user: { login: o.author } } : {}),
        });
      }
      if (url.includes("/pulls/1/files")) return jsonResponse([{ filename: "src/A.cs" }]);
      if (url.endsWith("/pulls/1/reviews") && method === "GET") return jsonResponse(o.existingReviews ?? []);
      if (url.endsWith("/pulls/1/reviews") && method === "POST") {
        const body = JSON.parse(String(init!.body)) as Posted;
        const badLine =
          body.comments.length > 0 &&
          body.comments.some((c) => (o.badLines ?? []).includes(c.line));
        if (body.event === undefined) {
          probes.push(body);
          if (badLine) return new Response("line must be part of the diff", { status: 422 });
          return jsonResponse({ id: 100 + probes.length, state: "PENDING" }, 200);
        }
        posts.push(body);
        if (body.event === "REQUEST_CHANGES" && o.author && o.login && o.author.toLowerCase() === o.login.toLowerCase()) {
          return jsonResponse(
            { message: "Unprocessable Entity", errors: ["Review Can not request changes on your own pull request"] },
            422,
          );
        }
        if (badLine) return new Response("line must be part of the diff", { status: 422 });
        return jsonResponse({ id: 5, html_url: "https://example/review/5" }, 201);
      }
      if (/\/pulls\/1\/reviews\/\d+$/.test(url) && method === "DELETE") return new Response(null, { status: 204 });
      if (url.includes("/issues/1/labels")) return jsonResponse([]);
      throw new Error("unexpected " + method + " " + url);
    }) as typeof fetch;
    return { posts, probes, fetchImpl, userCalls: () => userCalls };
  }

  const minorOnly: ReviewResult = {
    reviewId: "rev1",
    status: "completed",
    report: { summary: "nit", findings: [{ ...finding, severity: "low" }] },
  };

  it("posts COMMENT up front when the PR author is the token user", async () => {
    const gh = ownPrGithub({ author: "abu-osos", login: "Abu-Osos" });
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({ prUrl, result: minorOnly });
    expect(out).toMatchObject({ status: "created", label: ORP_REVIEW_PENDING_LABEL });
    expect(gh.posts.map((p) => p.event)).toEqual(["COMMENT"]);
    expect(gh.posts[0]!.comments).toHaveLength(1);
  });

  it("posts REQUEST_CHANGES when the PR author is someone else", async () => {
    const gh = ownPrGithub({ author: "janindu", login: "abu-osos" });
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    await poster.postReview({ prUrl, result: withFindings });
    expect(gh.posts.map((p) => p.event)).toEqual(["REQUEST_CHANGES"]);
  });

  it("falls back to COMMENT when GitHub rejects REQUEST_CHANGES on the reviewer's own PR, keeping inline comments", async () => {
    // /user lookup fails, so the own-PR rejection is detected from the 422 body.
    const own = ownPrGithub({ author: "abu-osos", login: "abu-osos" });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "https://api.github.com/user") return new Response("nope", { status: 403 });
      return own.fetchImpl(input, init);
    }) as typeof fetch;
    const poster = createGithubReviewPoster({ token: "t", fetchImpl });
    const out = await poster.postReview({ prUrl, result: findingsAt([[10, "medium"], [20, "low"]]) });
    expect(out).toMatchObject({ status: "created", label: ORP_REVIEW_PENDING_LABEL });
    expect(own.posts.map((p) => p.event)).toEqual(["REQUEST_CHANGES", "COMMENT"]);
    expect(own.posts[1]!.comments.map((c) => c.line)).toEqual([10, 20]);
    expect(own.posts[1]!.body).not.toContain("GitHub rejected the inline placement");
    expect(own.probes).toHaveLength(0);
  });

  it("own-PR fallback combined with an unplaceable inline comment keeps the other comments", async () => {
    const failing = ownPrGithub({ author: "abu-osos", login: "abu-osos", badLines: [20] });
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "https://api.github.com/user") return new Response("nope", { status: 403 });
      return failing.fetchImpl(input, init);
    }) as typeof fetch;
    const poster = createGithubReviewPoster({ token: "t", fetchImpl });
    const out = await poster.postReview({ prUrl, result: findingsAt([[10, "medium"], [20, "low"], [30, "info"]]) });
    expect(out.status).toBe("created");
    expect(failing.posts.map((p) => p.event)).toEqual(["REQUEST_CHANGES", "COMMENT", "COMMENT"]);
    const last = failing.posts[2]!;
    expect(last.comments.map((c) => c.line)).toEqual([10, 30]);
    expect(last.body).toContain("GitHub rejected the inline placement");
  });

  it("failed reviews stay COMMENT", async () => {
    const gh = ownPrGithub({ author: "janindu", login: "abu-osos" });
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    await poster.postReview({ prUrl, result: failed });
    expect(gh.posts.map((p) => p.event)).toEqual(["COMMENT"]);
  });

  it("idempotent retry recognizes an existing REQUEST_CHANGES review by its marker", async () => {
    const gh = ownPrGithub({
      author: "janindu",
      login: "abu-osos",
      existingReviews: [{ body: "<!-- x -->\n" + reviewIdMarker("rev1"), state: "CHANGES_REQUESTED" }],
    });
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({ prUrl, result: withFindings });
    expect(out).toMatchObject({ status: "skipped", label: ORP_REVIEW_PENDING_LABEL });
    expect(gh.posts).toHaveLength(0);
  });
});
