import { describe, expect, it } from "vitest";
import type { ReviewFinding, ReviewMetadata, ReviewResult } from "@osos-reviewer/shared";
import {
  ORP_REVIEW_COMPLETED_LABEL,
  ORP_REVIEW_PENDING_LABEL,
  createGithubReviewPoster,
} from "../src/github-review.js";
import {
  buildGithubReviewPayload,
  planGithubReview,
  repoMatches,
  reviewIdMarker,
  unreviewedFilesLine,
} from "../src/github-review-markdown.js";

const repos = [
  { id: "be", role: "backend" as const, githubRepo: "acme/be" },
  { id: "fe", role: "frontend" as const, githubRepo: "acme/fe" },
];

const pull = {
  owner: "acme",
  repo: "be",
  headSha: "abc123",
  filePaths: ["src/A.cs"],
};

function finding(partial: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    category: "other",
    severity: "medium",
    confidence: "confirmed",
    title: "t",
    description: "d",
    evidence: "e",
    filePath: "src/A.cs",
    lineStart: 10,
    ...partial,
  };
}

const largeMeta = (unreviewedFiles: number) =>
  ({
    primaryRepoId: "be",
    primaryBranch: "feat",
    targetBranch: "main",
    ticketId: null,
    companions: [],
    worktrees: [],
    diffChars: 1,
    largeReview: { clusters: 4, reviewedClusters: 3, excludedFiles: 0, unreviewedFiles },
  }) satisfies ReviewMetadata;

describe("repoMatches resolves configured repo ids and roles", () => {
  it("treats empty, owner/repo and the repo name as the PR's repo (case-insensitive)", () => {
    expect(repoMatches(undefined, "acme", "be")).toBe(true);
    expect(repoMatches("ACME/BE", "acme", "be")).toBe(true);
    expect(repoMatches("be", "acme", "be")).toBe(true);
  });
  it("resolves configured ids and roles to their GitHub repo", () => {
    expect(repoMatches("fe", "acme", "fe", repos)).toBe(true);
    expect(repoMatches("frontend", "acme", "fe", repos)).toBe(true);
    expect(repoMatches("backend", "acme", "be", repos)).toBe(true);
  });
  it("keeps genuine cross-repo findings out", () => {
    expect(repoMatches("fe", "acme", "be", repos)).toBe(false);
    expect(repoMatches("frontend", "acme", "be", repos)).toBe(false);
    expect(repoMatches("acme/fe", "acme", "be", repos)).toBe(false);
    expect(repoMatches("unknown", "acme", "be", repos)).toBe(false);
    // Without configured repos an id that is not the repo name stays cross-repo.
    expect(repoMatches("fe", "acme", "fe-web")).toBe(false);
  });
});

describe("planGithubReview with configured repos", () => {
  const result: ReviewResult = {
    reviewId: "r",
    status: "completed",
    report: {
      summary: "s",
      findings: [
        finding({ repo: "backend", title: "same repo by role" }),
        finding({ repo: "fe", title: "really cross repo", filePath: "src/x.ts" }),
      ],
    },
  };
  const ghPull = { owner: "acme", repo: "ososerp", headSha: "h", filePaths: ["src/A.cs"] };
  const ghRepos = [
    { id: "be", role: "backend" as const, githubRepo: "acme/ososerp" },
    { id: "fe", role: "frontend" as const, githubRepo: "acme/ososerp-web" },
  ];
  it("posts a finding tagged with the PR repo's id inline", () => {
    const plan = planGithubReview(
      { ...result, report: { summary: "s", findings: [finding({ repo: "be" })] } },
      ghPull,
      { repos: ghRepos },
    );
    expect(plan.inline).toHaveLength(1);
    expect(plan.unplaced).toHaveLength(0);
  });
  it("places same-repo role findings inline and keeps other-repo findings unplaced", () => {
    const plan = planGithubReview(result, ghPull, { repos: ghRepos });
    expect(plan.inline.map((i) => i.finding.title)).toEqual(["same repo by role"]);
    expect(plan.unplaced).toEqual([expect.objectContaining({ reason: "cross-repo" })]);
  });
  it("without configured repos, the id is still cross-repo (previous behavior)", () => {
    const plan = planGithubReview(
      { ...result, report: { summary: "s", findings: [finding({ repo: "be" })] } },
      ghPull,
    );
    expect(plan.unplaced).toEqual([expect.objectContaining({ reason: "cross-repo" })]);
  });
});

describe("unreviewed files in the GitHub review body", () => {
  it("adds one short line after the counts line, keeping marker first and the [OR] prefix", () => {
    const payload = buildGithubReviewPayload(
      {
        reviewId: "r1",
        status: "completed",
        metadata: largeMeta(12),
        report: { summary: "s", findings: [finding()] },
      },
      pull,
    );
    const lines = payload.body.split("\n");
    expect(lines[0]).toBe(reviewIdMarker("r1"));
    expect(lines[2]).toBe("[OR] 1 comment: 1 medium.");
    expect(lines[3]).toBe("12 files were not reviewed (review timed out or failed for part of the PR).");
  });
  it("adds nothing when every file was reviewed", () => {
    const payload = buildGithubReviewPayload(
      { reviewId: "r1", status: "completed", metadata: largeMeta(0), report: { summary: "s", findings: [finding()] } },
      pull,
    );
    expect(payload.body).not.toContain("not reviewed");
    expect(unreviewedFilesLine({ reviewId: "r", status: "completed" })).toBeNull();
  });
  it("uses the singular for one file", () => {
    expect(unreviewedFilesLine({ reviewId: "r", status: "completed", metadata: largeMeta(1) })).toBe(
      "1 file was not reviewed (review timed out or failed for part of the PR).",
    );
  });
  it("no findings but unreviewed files: a short COMMENT body, not the clean body", () => {
    const payload = buildGithubReviewPayload(
      { reviewId: "r1", status: "completed", metadata: largeMeta(5), report: { summary: "s", findings: [] } },
      pull,
    );
    expect(payload.event).toBe("COMMENT");
    expect(payload.body).toBe(
      [
        reviewIdMarker("r1"),
        "",
        "[OR] No findings in the reviewed files. 5 files were not reviewed (review timed out or failed for part of the PR).",
      ].join("\n"),
    );
  });
});

type Call = { method: string; url: string; body?: unknown };

function fakeGithub(files: Array<{ filename: string; patch?: string }> = [{ filename: "src/A.cs" }]) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, ...(body !== undefined ? { body } : {}) });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (url.endsWith("/pulls/1")) {
      return json({ title: "feat", head: { ref: "feat", sha: "abc123" }, base: { ref: "main" } });
    }
    if (url.includes("/pulls/1/files")) return json(files);
    if (url.endsWith("/pulls/1/reviews") && method === "GET") return json([]);
    if (url.endsWith("/pulls/1/reviews") && method === "POST") return json({ id: 1, html_url: "https://x/r" }, 201);
    if (url.includes("/issues/1/labels")) return json([]);
    if (url.endsWith("/user")) return json({ login: "or-bot" });
    throw new Error(`unexpected ${method} ${url}`);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const prUrl = "https://github.com/acme/be/pull/1";
const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST" && c.url.endsWith("/pulls/1/reviews"));
const labelPosts = (calls: Call[]) =>
  calls.filter((c) => c.method === "POST" && c.url.endsWith("/issues/1/labels")).map((c) => (c.body as { labels: string[] }).labels[0]);

describe("poster: unreviewed files and skipped reviews", () => {
  it("no findings but unreviewed files: posts a COMMENT review and marks pending, not completed", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({
      prUrl,
      result: { reviewId: "r1", status: "completed", metadata: largeMeta(7), report: { summary: "s", findings: [] } },
    });
    expect(out.label).toBe(ORP_REVIEW_PENDING_LABEL);
    expect(posts(gh.calls)).toHaveLength(1);
    const payload = posts(gh.calls)[0]!.body as { event: string; body: string };
    expect(payload.event).toBe("COMMENT");
    expect(payload.body).toContain("7 files were not reviewed");
    expect(labelPosts(gh.calls)).toEqual([ORP_REVIEW_PENDING_LABEL]);
  });
  it("findings plus unreviewed files: REQUEST_CHANGES with the unreviewed line", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    await poster.postReview({
      prUrl,
      result: { reviewId: "r1", status: "completed", metadata: largeMeta(3), report: { summary: "s", findings: [finding()] } },
    });
    const payload = posts(gh.calls)[0]!.body as { event: string; body: string };
    expect(payload.event).toBe("REQUEST_CHANGES");
    expect(payload.body).toContain("3 files were not reviewed");
  });
  it("posts findings tagged with the configured repo id inline", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl, repos });
    await poster.postReview({
      prUrl,
      result: { reviewId: "r1", status: "completed", report: { summary: "s", findings: [finding({ repo: "be" })] } },
    });
    const payload = posts(gh.calls)[0]!.body as { comments: unknown[]; body: string };
    expect(payload.comments).toHaveLength(1);
    expect(payload.body).not.toContain("cross-repo");
  });
  it("a clean review with every file reviewed still posts nothing and marks completed", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({
      prUrl,
      result: { reviewId: "r1", status: "completed", metadata: largeMeta(0), report: { summary: "s", findings: [] } },
    });
    expect(out.label).toBe(ORP_REVIEW_COMPLETED_LABEL);
    expect(posts(gh.calls)).toHaveLength(0);
  });
  it("a skipped docs-only review posts nothing and applies no label", async () => {
    const gh = fakeGithub();
    const poster = createGithubReviewPoster({ token: "t", fetchImpl: gh.fetchImpl });
    const out = await poster.postReview({
      prUrl,
      result: {
        reviewId: "r1",
        status: "completed",
        metadata: { ...largeMeta(0), skipReason: "brain_docs_only" },
        report: { summary: "skipped", findings: [] },
      },
    });
    expect(out).toMatchObject({ status: "skipped", label: null });
    expect(posts(gh.calls)).toHaveLength(0);
    expect(gh.calls.some((c) => c.url.includes("/labels"))).toBe(false);
  });
});
