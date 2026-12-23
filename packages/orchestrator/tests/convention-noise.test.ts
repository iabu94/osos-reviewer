import { describe, expect, it } from "vitest";
import type { FindingSeverity, ReviewFinding, ReviewResult } from "@osos-reviewer/shared";
import {
  ORP_REVIEW_COMPLETED_LABEL,
  ORP_REVIEW_PENDING_LABEL,
  createGithubReviewPoster,
  hasActionableFindings,
} from "../src/github-review.js";
import {
  buildGithubReviewPayload,
  isActionableFinding,
  partitionFindings,
} from "../src/github-review-markdown.js";
import { buildReviewPrompt, REPO_CONVENTION_GUIDANCE_LINES } from "../src/prompt.js";
import { buildClusterPrompt, buildMergePrompt } from "../src/large-review/prompts.js";
import type { CoverageInfo } from "../src/large-review/types.js";
import { mkCluster } from "./large-review/helpers.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

type Call = { method: string; url: string; body?: unknown };

function fakeGithub() {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, ...(body !== undefined ? { body } : {}) });
    if (url.endsWith("/pulls/1")) {
      return jsonResponse({ title: "feat: demo", head: { ref: "feat", sha: "abc123" }, base: { ref: "main" } });
    }
    if (url.includes("/pulls/1/files")) {
      return jsonResponse([{ filename: "src/A.cs" }, { filename: "src/B.cs" }]);
    }
    if (url.endsWith("/pulls/1/reviews") && method === "GET") return jsonResponse([]);
    if (url.endsWith("/pulls/1/reviews") && method === "POST") {
      return jsonResponse({ id: 99, html_url: "https://github.com/acme/be/pull/1#pullrequestreview-99" }, 201);
    }
    if (url.includes("/issues/1/labels")) return jsonResponse([]);
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const prUrl = "https://github.com/acme/be/pull/1";

function finding(severity: FindingSeverity, title: string, filePath: string, lineStart: number | null = 10): ReviewFinding {
  return {
    category: "coding_standard",
    severity,
    confidence: "confirmed",
    title,
    description: "d",
    evidence: "e",
    repo: "acme/be",
    filePath,
    lineStart,
  };
}

function result(findings: ReviewFinding[]): ReviewResult {
  return { reviewId: "rev-noise", status: "completed", report: { summary: "summary", findings } };
}

const reviewPosts = (calls: Call[]) =>
  calls.filter((c) => c.method === "POST" && c.url.endsWith("/pulls/1/reviews"));
const labelOps = (calls: Call[]) =>
  calls
    .filter((c) => c.url.includes("/issues/1/labels"))
    .map((c) =>
      c.method === "POST"
        ? `add:${(c.body as { labels: string[] }).labels.join(",")}`
        : `remove:${decodeURIComponent(c.url.split("/labels/")[1]!)}`,
    );

describe("actionable severity helpers", () => {
  it("defaults to medium: medium/high/critical actionable, low/info minor", () => {
    expect(isActionableFinding({ severity: "critical" })).toBe(true);
    expect(isActionableFinding({ severity: "high" })).toBe(true);
    expect(isActionableFinding({ severity: "medium" })).toBe(true);
    expect(isActionableFinding({ severity: "low" })).toBe(false);
    expect(isActionableFinding({ severity: "info" })).toBe(false);
  });

  it("honours a custom threshold", () => {
    expect(isActionableFinding({ severity: "low" }, "low")).toBe(true);
    expect(isActionableFinding({ severity: "info" }, "low")).toBe(false);
    expect(isActionableFinding({ severity: "info" }, "info")).toBe(true);
    expect(isActionableFinding({ severity: "medium" }, "high")).toBe(false);
  });

  it("treats unknown severities as actionable", () => {
    expect(isActionableFinding({ severity: "weird" as FindingSeverity })).toBe(true);
  });

  it("partitions and detects actionable findings", () => {
    const fs = [finding("low", "l", "src/A.cs"), finding("high", "h", "src/A.cs"), finding("info", "i", "src/A.cs")];
    const { actionable, minor } = partitionFindings(fs);
    expect(actionable.map((f) => f.title)).toEqual(["h"]);
    expect(minor.map((f) => f.title)).toEqual(["l", "i"]);
    expect(hasActionableFindings(result(fs))).toBe(true);
    expect(hasActionableFindings(result(fs.slice(0, 1).concat(fs.slice(2))))).toBe(false);
    expect(hasActionableFindings({ reviewId: "x", status: "completed" })).toBe(false);
  });
});

describe("nit-only and mixed GitHub delivery", () => {
  it("low/info-only findings: posts NO review, adds completed, removes pending", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({
      prUrl,
      result: result([finding("low", "Eager change detection", "src/A.cs"), finding("info", "Confirm naming", "src/B.cs")]),
    });
    expect(out).toMatchObject({ status: "skipped", label: ORP_REVIEW_COMPLETED_LABEL });
    expect(reviewPosts(gh.calls)).toHaveLength(0);
    expect(labelOps(gh.calls)).toEqual([
      `add:${ORP_REVIEW_COMPLETED_LABEL}`,
      `remove:${ORP_REVIEW_PENDING_LABEL}`,
    ]);
  });

  it("mixed findings: posts pending review with inline comments only for medium+", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({
      prUrl,
      result: result([
        finding("medium", "Real bug", "src/A.cs"),
        finding("low", "Style nit", "src/B.cs", 20),
        finding("info", "Minor note", "src/B.cs", 30),
        finding("critical", "Security issue", "src/B.cs", 40),
      ]),
    });
    expect(out).toMatchObject({ status: "created", label: ORP_REVIEW_PENDING_LABEL });
    const posts = reviewPosts(gh.calls);
    expect(posts).toHaveLength(1);
    const payload = posts[0]!.body as { body: string; comments: Array<{ path: string; line: number; body: string }> };
    expect(payload.comments.map((c) => c.line)).toEqual([10, 40]);
    expect(payload.comments.some((c) => /LOW|INFO/.test(c.body))).toBe(false);
    expect(payload.body).toContain("Real bug");
    expect(payload.body).toContain("<details>");
    expect(payload.body).toContain("<summary>Minor notes (2)</summary>");
    expect(payload.body).toContain("Style nit");
    expect(payload.body).toContain("Minor note");
    expect(payload.body.indexOf("<details>")).toBeLessThan(payload.body.indexOf("Style nit"));
    expect(labelOps(gh.calls)).toEqual([
      `add:${ORP_REVIEW_PENDING_LABEL}`,
      `remove:${ORP_REVIEW_COMPLETED_LABEL}`,
    ]);
  });

  it("threshold low: low nits become actionable, info stays minor", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl, minActionableSeverity: "low" });
    const out = await poster.postReview({
      prUrl,
      result: result([finding("low", "Low nit", "src/A.cs"), finding("info", "Info note", "src/B.cs", 20)]),
    });
    expect(out.label).toBe(ORP_REVIEW_PENDING_LABEL);
    const payload = reviewPosts(gh.calls)[0]!.body as { body: string; comments: Array<{ line: number }> };
    expect(payload.comments.map((c) => c.line)).toEqual([10]);
    expect(payload.body).toContain("<summary>Minor notes (1)</summary>");
  });

  it("threshold info restores legacy behavior: every finding is actionable", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl, minActionableSeverity: "info" });
    const out = await poster.postReview({
      prUrl,
      result: result([finding("low", "Low nit", "src/A.cs"), finding("info", "Info note", "src/B.cs", 20)]),
    });
    expect(out.label).toBe(ORP_REVIEW_PENDING_LABEL);
    const payload = reviewPosts(gh.calls)[0]!.body as { body: string; comments: unknown[] };
    expect(payload.comments).toHaveLength(2);
    expect(payload.body).not.toContain("<details>");
  });

  it("threshold high: medium-only review is treated as minor-only", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl, minActionableSeverity: "high" });
    const out = await poster.postReview({ prUrl, result: result([finding("medium", "Medium", "src/A.cs")]) });
    expect(out).toMatchObject({ status: "skipped", label: ORP_REVIEW_COMPLETED_LABEL });
    expect(reviewPosts(gh.calls)).toHaveLength(0);
  });

  it("failed reviews are still posted and never labelled, regardless of threshold", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({
      prUrl,
      result: { reviewId: "rev-noise", status: "failed", error: { code: "claude_timeout", message: "timed out" } },
    });
    expect(out.label).toBeNull();
    expect(reviewPosts(gh.calls)).toHaveLength(1);
    expect(labelOps(gh.calls)).toEqual([]);
  });
});

describe("buildGithubReviewPayload minor notes", () => {
  const pull = { owner: "acme", repo: "be", headSha: "abc123", filePaths: ["src/A.cs", "src/B.cs"] };

  it("omits the Minor notes section when every finding is actionable", () => {
    const payload = buildGithubReviewPayload(result([finding("medium", "m", "src/A.cs")]), pull);
    expect(payload.body).not.toContain("Minor notes");
    expect(payload.comments).toHaveLength(1);
  });

  it("minor finding without a line is still listed under Minor notes", () => {
    const payload = buildGithubReviewPayload(
      result([finding("high", "h", "src/A.cs"), finding("low", "no line nit", "src/B.cs", null)]),
      pull,
    );
    expect(payload.comments).toHaveLength(1);
    expect(payload.body).toContain("<summary>Minor notes (1)</summary>");
    expect(payload.body).toContain("no line nit");
  });

  it("minor-only payload (defensive) has no inline comments", () => {
    const payload = buildGithubReviewPayload(result([finding("low", "nit", "src/A.cs")]), pull);
    expect(payload.comments).toHaveLength(0);
    expect(payload.body).toContain("No findings at or above the actionable severity threshold.");
    expect(payload.body).toContain("<summary>Minor notes (1)</summary>");
  });
});

describe("repository-convention prompt guidance", () => {
  const metadata = {
    primaryRepoId: "fe",
    primaryBranch: "feature/ABC-1",
    targetBranch: "develop",
    ticketId: "ABC-1",
    companions: [],
    worktrees: ["/p"],
    diffChars: 10,
  };
  const request = { prUrl: "https://github.com/acme/fe/pull/1", reviewId: "rev1" };
  const expected = [
    "Respect established repository-wide conventions",
    "default/Eager Angular change detection",
    "Reserve medium/high/critical severity for concrete bugs",
    "Classify pure style preferences, minor duplication nits",
  ];

  it("single-pass prompt includes the guidance", () => {
    const prompt = buildReviewPrompt({
      request,
      metadata,
      diff: "+x\n",
      primaryWorktree: "/p",
      backendRepoIds: ["be"],
      frontendRepoIds: ["fe"],
    });
    for (const line of expected) expect(prompt).toContain(line);
    for (const line of REPO_CONVENTION_GUIDANCE_LINES) expect(prompt).toContain(line);
  });

  const cluster = mkCluster("a");

  it("cluster prompt includes the guidance", () => {
    const prompt = buildClusterPrompt({
      request,
      metadata,
      cluster,
      contextPack: "ctx",
      clusterNames: ["cluster-a"],
      primaryWorktree: "/p",
      backendRepoIds: ["be"],
      frontendRepoIds: ["fe"],
    });
    for (const line of expected) expect(prompt).toContain(line);
  });

  it("merge prompt includes the guidance", () => {
    const prompt = buildMergePrompt({
      request,
      metadata,
      outcomes: [],
      coverage: { totalClusters: 0, reviewedClusters: 0, unreviewedFiles: [], excluded: [], truncatedFiles: [] } satisfies CoverageInfo,
    });
    for (const line of expected) expect(prompt).toContain(line);
  });
});
