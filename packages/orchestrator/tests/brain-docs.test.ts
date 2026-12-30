import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { brainDocsSkipSummary, isBrainDocsOnlyPr, isBrainDocsPath } from "../src/brain-docs.js";
import { fetchPrBaseBranch, listPullFilePaths } from "../src/github-pr.js";
import { handleGithubWebhook, type GithubWebhookWorker } from "../src/github-webhook.js";

// File list of a real docs-only PR (ososerp#16645): every path is under Brain/.
const BRAIN_PR_FILES = [
  "Brain/DMS/DailyNotes/2026-12-17/Someone.md",
  "Brain/PMO/Docs/Backend/api-catalogue.md",
  "Brain/PMO/Stories/PMO Sprint 43/OOTB-19166-implementation-report.md",
  "Brain/PMO/Stories/StoryBoard.md",
];

describe("isBrainDocsOnlyPr", () => {
  it("is true when every changed file is under the top-level Brain/ folder", () => {
    expect(isBrainDocsOnlyPr(BRAIN_PR_FILES)).toBe(true);
    expect(isBrainDocsOnlyPr(["./Brain/a.md"])).toBe(true);
  });
  it("is false for mixed PRs, nested Brain folders, other casing, and empty lists", () => {
    expect(isBrainDocsOnlyPr([...BRAIN_PR_FILES, "src/Modules/Cms/Service.cs"])).toBe(false);
    expect(isBrainDocsOnlyPr(["docs/Brain/a.md"])).toBe(false);
    expect(isBrainDocsOnlyPr(["brain/a.md"])).toBe(false);
    expect(isBrainDocsOnlyPr(["BrainStorm/a.md"])).toBe(false);
    expect(isBrainDocsOnlyPr([])).toBe(false);
  });
  it("isBrainDocsPath checks one path", () => {
    expect(isBrainDocsPath("Brain/x.md")).toBe(true);
    expect(isBrainDocsPath("src/Brain/x.md")).toBe(false);
  });
  it("names OR and the toggle in the skip summary", () => {
    expect(brainDocsSkipSummary(13)).toContain("OR skipped this review: all 13 changed files are under the top-level Brain/");
    expect(brainDocsSkipSummary(1)).toContain("the only changed file is");
    expect(brainDocsSkipSummary(2)).toContain("SKIP_BRAIN_DOCS_PRS=false");
  });
});

const secret = "s";
const repos = [{ githubRepo: "pbsgears/ososerp" }];
function payload() {
  return {
    action: "opened",
    number: 16645,
    pull_request: {
      number: 16645,
      draft: false,
      title: "docs: brain notes",
      html_url: "https://github.com/pbsgears/ososerp/pull/16645",
      labels: [],
      head: { sha: "deadbeef", ref: "develop/PMO-DMS/user/OOTB-0000-Brain-File" },
      base: { ref: "feature/pmo-dms/version/0.14.0" },
    },
    repository: { full_name: "pbsgears/ososerp" },
  };
}
async function send(opts: {
  listPullFilePaths?: (repo: string, n: number) => Promise<string[]>;
  skipBrainDocsPrs?: boolean;
}) {
  const body = Buffer.from(JSON.stringify(payload()));
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const calls: unknown[] = [];
  const worker: GithubWebhookWorker = {
    async enqueue(input) {
      calls.push(input);
      return { reviewId: "rid", duplicated: false };
    },
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const result = await handleGithubWebhook(
    { headers: { signature, event: "pull_request" }, rawBody: body },
    { secret, repos, worker, logger, ...opts },
  );
  return { result, calls, logger };
}

describe("GitHub webhook: docs-only Brain PRs", () => {
  it("ignores a docs-only Brain PR before enqueueing (no review, no Claude call)", async () => {
    const list = vi.fn(async () => BRAIN_PR_FILES);
    const { result, calls, logger } = await send({ listPullFilePaths: list });
    expect(list).toHaveBeenCalledWith("pbsgears/ososerp", 16645);
    expect(result).toEqual({ status: 200, body: { status: "ignored", reason: "brain_docs_only_pr", files: 4 } });
    expect(calls).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      "github webhook ignored: docs-only Brain PR",
      expect.objectContaining({ number: 16645, files: 4 }),
    );
  });
  it("enqueues a mixed PR", async () => {
    const { result, calls } = await send({ listPullFilePaths: async () => [...BRAIN_PR_FILES, "src/A.cs"] });
    expect(result.status).toBe(202);
    expect(calls).toHaveLength(1);
  });
  it("enqueues when SKIP_BRAIN_DOCS_PRS is off, without listing files", async () => {
    const list = vi.fn(async () => BRAIN_PR_FILES);
    const { result } = await send({ listPullFilePaths: list, skipBrainDocsPrs: false });
    expect(result.status).toBe(202);
    expect(list).not.toHaveBeenCalled();
  });
  it("fails open: enqueues and warns when the file list is unavailable", async () => {
    const { result, calls, logger } = await send({
      listPullFilePaths: async () => {
        throw new Error("rate limited");
      },
    });
    expect(result.status).toBe(202);
    expect(calls).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "github webhook: PR file list unavailable for the docs-only Brain check",
      expect.objectContaining({ err: "rate limited" }),
    );
  });
});

function pagedFetch(pages: string[][]) {
  const urls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    const page = Number(/[?&]page=(\d+)/.exec(url)?.[1] ?? "1");
    const headers = new Headers();
    if (page < pages.length) {
      headers.set("link", `<https://api.github.com/repos/o/r/pulls/1/files?per_page=100&page=${page + 1}>; rel="next"`);
    }
    return new Response(JSON.stringify(pages[page - 1]!.map((filename) => ({ filename }))), { status: 200, headers });
  }) as typeof fetch;
  return { urls, fetchImpl };
}

describe("listPullFilePaths", () => {
  it("follows pagination", async () => {
    const gh = pagedFetch([["Brain/a.md"], ["Brain/b.md"]]);
    const paths = await listPullFilePaths("o/r", 1, { token: "t", fetchImpl: gh.fetchImpl });
    expect(paths).toEqual(["Brain/a.md", "Brain/b.md"]);
    expect(gh.urls).toHaveLength(2);
  });
  it("stops at the first path matching stopWhen", async () => {
    const gh = pagedFetch([["Brain/a.md", "src/x.cs"], ["Brain/b.md"]]);
    const paths = await listPullFilePaths("o/r", 1, {
      token: "t",
      fetchImpl: gh.fetchImpl,
      stopWhen: (p) => !isBrainDocsPath(p),
    });
    expect(paths).toEqual(["Brain/a.md", "src/x.cs"]);
    expect(isBrainDocsOnlyPr(paths)).toBe(false);
    expect(gh.urls).toHaveLength(1);
  });
  it("throws instead of returning a partial list past maxPages", async () => {
    const gh = pagedFetch([["Brain/a.md"], ["Brain/b.md"], ["Brain/c.md"]]);
    await expect(listPullFilePaths("o/r", 1, { token: "t", fetchImpl: gh.fetchImpl, maxPages: 2 })).rejects.toThrow(
      /more than 200 files/,
    );
  });
});

describe("fetchPrBaseBranch", () => {
  it("returns the current base ref with one request", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ base: { ref: "feature/x" } }), { status: 200 });
    }) as typeof fetch;
    await expect(fetchPrBaseBranch("https://github.com/o/r/pull/7", { token: "t", fetchImpl })).resolves.toBe("feature/x");
    expect(urls).toEqual(["https://api.github.com/repos/o/r/pulls/7"]);
  });
  it("throws on API failure", async () => {
    const fetchImpl = (async () => new Response("no", { status: 502 })) as typeof fetch;
    await expect(fetchPrBaseBranch("https://github.com/o/r/pull/7", { token: "t", fetchImpl })).rejects.toThrow(/502/);
  });
});
