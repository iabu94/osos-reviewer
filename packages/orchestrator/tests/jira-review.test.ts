import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { loadConfig, type AppConfig } from "@osos-reviewer/shared";
import { createFixtureRepo } from "../../git-manager/tests/fixture-repo.js";
import { runReview, type ReviewDeps } from "../src/review.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function claudeSpy() {
  return vi.fn(async (_opts: { prompt: string }) => ({
    exitCode: 0,
    stdout: JSON.stringify({
      type: "result",
      subtype: "success",
      structured_output: { summary: "looks fine", findings: [] },
    }),
    stderr: "",
    timedOut: false,
  }));
}

async function setup(jiraEnv: Record<string, string> = {}) {
  const be = await createFixtureRepo();
  const fe = await createFixtureRepo();
  cleanups.push(be.cleanup, fe.cleanup);
  const worktreeRoot = await mkdtemp(join(tmpdir(), "orch-jira-"));
  cleanups.push(async () => rm(worktreeRoot, { recursive: true, force: true }));
  const config = loadConfig({
    DATABASE_URL: "postgres://review:review@localhost:5433/review",
    WORKTREE_ROOT: worktreeRoot,
    EMBEDDING_PROVIDER: "fake",
    REPOS_JSON: JSON.stringify([
      { id: "be", role: "backend", localPath: be.repoPath, defaultBaseBranch: "develop", githubRepo: "acme/backend" },
      { id: "fe", role: "frontend", localPath: fe.repoPath, defaultBaseBranch: "develop", githubRepo: "acme/frontend" },
    ]),
    ...jiraEnv,
  });
  return config;
}

function deps(
  config: AppConfig,
  runClaude: ReturnType<typeof claudeSpy>,
  jiraFetch?: typeof fetch,
): ReviewDeps & { logger: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } } {
  return {
    config,
    requireDb: false,
    claudeCliPath: "claude",
    mcpServerCommand: "echo",
    mcpServerArgs: [],
    getPrBranches: async () => ({
      primaryBranch: "feature/ABC-123",
      targetBranch: "develop",
      headRef: "feature/ABC-123",
      title: "[ABC-123] change",
      body: "Implements ABC-123.",
    }),
    listRemoteBranches: async (repoPath) =>
      (await execa("git", ["branch", "-r"], { cwd: repoPath })).stdout.split("\n").map((l) => l.trim()).filter(Boolean),
    runClaude: runClaude as unknown as ReviewDeps["runClaude"],
    jiraFetch,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}

const jiraEnv = {
  JIRA_BASE_URL: "https://example.atlassian.net",
  JIRA_EMAIL: "bot@example.com",
  JIRA_API_TOKEN: "tok-very-secret",
};

function issueResponse() {
  return new Response(
    JSON.stringify({
      fields: {
        summary: "Keep full precision",
        issuetype: { name: "Story" },
        status: { name: "Open" },
        description: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Store unrounded values." }] }] },
        comment: { total: 0, comments: [] },
      },
    }),
    { status: 200 },
  );
}

describe("Jira context in runReview", () => {
  it("injects Jira story context into the single-pass prompt", async () => {
    const config = await setup(jiraEnv);
    const runClaude = claudeSpy();
    const jiraFetch = vi.fn(async () => issueResponse());
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/1", reviewId: "rev-jira-ok" },
      deps(config, runClaude, jiraFetch as unknown as typeof fetch),
    );
    expect(result.status).toBe("completed");
    expect(jiraFetch).toHaveBeenCalledTimes(1);
    const prompt = runClaude.mock.calls[0]![0].prompt;
    expect(prompt).toContain("BEGIN JIRA STORY CONTEXT");
    expect(prompt).toContain("## ABC-123: Keep full precision");
    expect(prompt).toContain("Store unrounded values.");
    expect(prompt).not.toContain("tok-very-secret");
  });

  it("fails open and completes the review when Jira fails", async () => {
    const config = await setup(jiraEnv);
    const runClaude = claudeSpy();
    const jiraFetch = vi.fn(async () => new Response("nope", { status: 401 }));
    const d = deps(config, runClaude, jiraFetch as unknown as typeof fetch);
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/1", reviewId: "rev-jira-fail" },
      d,
    );
    expect(result.status).toBe("completed");
    expect(runClaude.mock.calls[0]![0].prompt).not.toContain("JIRA STORY CONTEXT");
    expect(d.logger.warn).toHaveBeenCalledWith(
      "Jira context fetch failed; continuing without this issue",
      expect.objectContaining({ issueKey: "ABC-123" }),
    );
    expect(JSON.stringify(d.logger.warn.mock.calls)).not.toContain("tok-very-secret");
  });

  it("does not call Jira when Jira is not configured", async () => {
    const config = await setup();
    const runClaude = claudeSpy();
    const jiraFetch = vi.fn(async () => issueResponse());
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/1", reviewId: "rev-jira-off" },
      deps(config, runClaude, jiraFetch as unknown as typeof fetch),
    );
    expect(result.status).toBe("completed");
    expect(jiraFetch).not.toHaveBeenCalled();
    expect(runClaude.mock.calls[0]![0].prompt).not.toContain("JIRA STORY CONTEXT");
  });

  it("does not call Jira when JIRA_CONTEXT_ENABLED=false", async () => {
    const config = await setup({ ...jiraEnv, JIRA_CONTEXT_ENABLED: "false" });
    const runClaude = claudeSpy();
    const jiraFetch = vi.fn(async () => issueResponse());
    const result = await runReview(
      { prUrl: "https://github.com/acme/backend/pull/1", reviewId: "rev-jira-disabled" },
      deps(config, runClaude, jiraFetch as unknown as typeof fetch),
    );
    expect(result.status).toBe("completed");
    expect(jiraFetch).not.toHaveBeenCalled();
  });
});
